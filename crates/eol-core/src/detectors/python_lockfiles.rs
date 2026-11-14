//! Port of `detectors/python-lockfiles.ts`: `uv.lock`, `poetry.lock`, `Pipfile.lock` and pinned
//! `requirements*.txt` lines. Lock findings anchor on `pyproject.toml` or a sibling
//! `requirements.txt` when the package is declared there.

use std::collections::HashMap;

use super::jsonc::Node;
use super::types::{
    Anchor, DetectContext, DetectError, DetectResult, Detector, Finding, SourceFile,
};
use super::util::json_deps::parse_checked;
use super::util::line_index::LineIndex;
use super::util::manifest_anchor::{ManifestAnchors, ManifestKind};
use super::util::{base_name, dir_of, is_js_ws, join_path, re, FnDetector};
use crate::types::{Ecosystem, Range, Source};

/// Anchor in pyproject.toml first, then a sibling requirements.txt.
fn py_anchor(anchors: &mut ManifestAnchors, file: &SourceFile, name: &str) -> Option<Anchor> {
    let dir = dir_of(&file.path);
    for (path, kind) in [
        (join_path(dir, "pyproject.toml"), ManifestKind::TomlDeps),
        (
            join_path(dir, "requirements.txt"),
            ManifestKind::Requirements,
        ),
    ] {
        if let Some(range) = anchors.anchor(&path, name, kind) {
            return Some(Anchor { file: path, range });
        }
    }
    None
}

fn lock_finding(
    detector: &str,
    file: &SourceFile,
    anchors: &mut ManifestAnchors,
    name: &str,
    version: &str,
    range: Range,
    entry: &str,
) -> Finding {
    let mut f = Finding::new(
        detector,
        Ecosystem::Pypi,
        name,
        version,
        Source::Lock,
        &file.path,
        range,
        format!("{} {entry} {version}", base_name(&file.path)),
    );
    f.version = Some(version.to_string());
    f.optional = true;
    f.anchor = py_anchor(anchors, file, name);
    f
}

fn starts_with_digit(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_digit)
}

/// `[[package]]` tables of a uv.lock / poetry.lock, with the line of each version.
fn toml_lock(detector: &str, file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let body = file.text.strip_prefix('\u{FEFF}').unwrap_or(&file.text);
    let doc: toml::Table = toml::from_str(body).map_err(|e| DetectError {
        message: format!("Invalid TOML: {}", e.message()),
    })?;
    let pkgs: &[toml::Value] = doc
        .get("package")
        .and_then(toml::Value::as_array)
        .map_or(&[], |a| a.as_slice());
    let ix = LineIndex::new(&file.text);
    let header = re!(r"^\s*\[\[\s*package\s*\]\]");
    let table = re!(r"^\s*\[");
    let version_re = re!(r#"^version\s*=\s*"([^"]*)""#);
    // The version line of each `[[package]]` block, in file order (`None` before one is seen).
    let mut blocks: Vec<Option<usize>> = Vec::new();
    let mut open = false;
    for i in 0..ix.line_count() {
        let l = ix.line(i).unwrap_or("");
        if header.is_match(l) {
            blocks.push(None);
            open = true;
            continue;
        }
        if table.is_match(l) {
            open = false;
            continue;
        }
        if open && version_re.is_match(l) {
            if let Some(b) = blocks.last_mut() {
                *b = Some(i);
            }
        }
    }
    let mut anchors = ManifestAnchors::new(ctx);
    let mut out = Vec::new();
    for (idx, p) in pkgs.iter().enumerate() {
        let Some(Some(vline)) = blocks.get(idx) else {
            continue;
        };
        let Some(p) = p.as_table() else { continue };
        let (Some(name), Some(version)) = (
            p.get("name").and_then(toml::Value::as_str),
            p.get("version").and_then(toml::Value::as_str),
        ) else {
            continue;
        };
        if let Some(src) = p.get("source").and_then(toml::Value::as_table) {
            if ["editable", "virtual", "directory", "git", "path"]
                .iter()
                .any(|k| src.contains_key(*k))
            {
                continue;
            }
        }
        if !starts_with_digit(version) {
            continue;
        }
        let Some(range) = ix.find_on_line(*vline, version, 0) else {
            continue;
        };
        out.push(lock_finding(
            detector,
            file,
            &mut anchors,
            name,
            version,
            range,
            name,
        ));
    }
    Ok(out)
}

fn uv_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    toml_lock("uv-lock", file, ctx)
}

fn poetry_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    toml_lock("poetry-lock", file, ctx)
}

fn pipfile_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let root = parse_checked(&file.text)?;
    if root.as_object().is_none() {
        return Ok(vec![]);
    }
    let ix = LineIndex::new(&file.text);
    let mut anchors = ManifestAnchors::new(ctx);
    let mut out = Vec::new();
    let python = root
        .get("_meta")
        .and_then(|m| m.get("requires"))
        .and_then(|r| r.get("python_version"));
    if let Some((py, v)) = python.and_then(|n| Some((n, n.as_str()?))) {
        if starts_with_digit(v) {
            let mut f = Finding::new(
                "pipfile-lock",
                Ecosystem::Runtime,
                "python",
                v,
                Source::Lock,
                &file.path,
                ix.range(py.start + 1, py.end - 1),
                format!("Pipfile.lock python_version {v}"),
            );
            f.product = Some("python".into());
            f.version = Some(v.to_string());
            out.push(f);
        }
    }
    let version_re = re!(r"^==\s*(\d[^\s,;]*)$");
    for section in ["default", "develop"] {
        let Some(props) = root.get(section).and_then(Node::as_object) else {
            continue;
        };
        // `findNodeAtLocation(root, [section, name, 'version'])` resolves to the first entry named `name`.
        let mut first: HashMap<&str, Option<&Node>> = HashMap::new();
        for (name, val) in props {
            let v = *first.entry(name).or_insert_with(|| val.get("version"));
            let Some(v) = v else { continue };
            let Some(text) = v.as_str() else { continue };
            let Some(m) = version_re.captures(text).and_then(|c| c.get(1)) else {
                continue;
            };
            let ver = m.as_str();
            // TS indexes the decoded value but applies it to source offsets.
            let start = v.start + 1 + text.find(ver).unwrap_or(0);
            out.push(lock_finding(
                "pipfile-lock",
                file,
                &mut anchors,
                name,
                ver,
                ix.range(start, v.end - 1),
                &format!("{section}.{name}"),
            ));
        }
    }
    Ok(out)
}

fn requirements(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    // The TS pattern ends in the look-ahead `(?=\s|;|,|#|$)`, checked below instead.
    let pin = re!(r"^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*===?\s*(\d[\w.!+]*)");
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for i in 0..ix.line_count() {
        let line = ix.line(i).unwrap_or("");
        let Some(m) = pin.captures(line) else {
            continue;
        };
        let (Some(name), Some(ver)) = (m.get(1), m.get(2)) else {
            continue;
        };
        let ok = line[ver.end()..]
            .chars()
            .next()
            .is_none_or(|c| is_js_ws(c) || matches!(c, ';' | ',' | '#'));
        if !ok {
            continue;
        }
        let mut f = Finding::new(
            "requirements",
            Ecosystem::Pypi,
            name.as_str(),
            ver.as_str(),
            Source::Lock,
            &file.path,
            ix.line_range(i, ver.start(), ver.end()),
            format!(
                "{} {}=={}",
                base_name(&file.path),
                name.as_str(),
                ver.as_str()
            ),
        );
        f.version = Some(ver.as_str().to_string());
        f.optional = true;
        out.push(f);
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![
        Box::new(FnDetector {
            id: "uv-lock",
            globs: &["**/uv.lock"],
            examples: &["uv.lock"],
            f: uv_lock,
        }),
        Box::new(FnDetector {
            id: "poetry-lock",
            globs: &["**/poetry.lock"],
            examples: &["poetry.lock"],
            f: poetry_lock,
        }),
        Box::new(FnDetector {
            id: "pipfile-lock",
            globs: &["**/Pipfile.lock"],
            examples: &["Pipfile.lock"],
            f: pipfile_lock,
        }),
        Box::new(FnDetector {
            id: "requirements",
            globs: &["**/requirements*.txt"],
            examples: &["requirements.txt", "requirements-dev.txt"],
            f: requirements,
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detectors::testutil::*;

    fn names(f: &[Finding]) -> Vec<(&str, &str)> {
        f.iter()
            .map(|f| (f.name.as_str(), f.version.as_deref().unwrap()))
            .collect()
    }

    #[test]
    fn uv_and_poetry_lock_packages() {
        let f = run(
            "uv.lock",
            "version = 1\n\n[[package]]\nname = \"django\"\nversion = \"4.2.16\"\n",
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].ecosystem, Ecosystem::Pypi);
        assert_eq!(f[0].source, Source::Lock);
        assert!(f[0].optional);
        assert_eq!(f[0].detector, "uv-lock");
        assert_eq!(f[0].context, "uv.lock django 4.2.16");
        assert_eq!(f[0].raw_version, "4.2.16");
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (4, 11, 17)
        );
        let f = run(
            "poetry.lock",
            "[[package]]\nname = \"Django\"\nversion = \"4.2.16\"\n",
        );
        assert_eq!(names(&f), [("Django", "4.2.16")]);
        assert_eq!(f[0].detector, "poetry-lock");
    }

    #[test]
    fn uv_lock_skips_local_sources_and_non_numeric_versions() {
        let t = "[[package]]\nname = \"me\"\nversion = \"0.1.0\"\nsource = { editable = \".\" }\n\n[[package]]\nname = \"django\"\nversion = \"4.2.16\"\nsource = { registry = \"https://pypi.org/simple\" }\n\n[[package]]\nname = \"g\"\nversion = \"1.0\"\nsource = { git = \"https://x\" }\n\n[[package]]\nname = \"w\"\nversion = \"dev\"\n";
        assert_eq!(names(&run("uv.lock", t)), [("django", "4.2.16")]);
    }

    #[test]
    fn packages_after_other_tables_and_sub_tables() {
        let t = "[[package]]\nname = \"a\"\nversion = \"1.0.0\"\n\n[package.metadata]\nversion = \"9.9.9\"\n\n[[package]]\nname = \"b\"\nversion = \"2.0.0\"\n";
        let f = run("poetry.lock", t);
        assert_eq!(names(&f), [("a", "1.0.0"), ("b", "2.0.0")]);
        assert_eq!(f[1].range.start.line, 9);
    }

    #[test]
    fn toml_lock_errors_and_escapes() {
        assert!(try_run("uv.lock", "[[package\nname =").is_err());
        assert!(run("uv.lock", "").is_empty());
        assert!(run("uv.lock", "package = 1\n").is_empty());
        // a version written with an escape is not found verbatim on its line
        let t = "[[package]]\nname = \"a\"\nversion = \"1.\\u0030\"\n";
        assert!(run("uv.lock", t).is_empty());
    }

    #[test]
    fn toml_lock_crlf_bom_non_ascii() {
        let t = "\u{feff}# é😀\r\nversion = 1\r\n\r\n[[package]]\r\nname = \"django\"\r\nversion = \"4.2.16\"\r\n";
        let f = run("uv.lock", t);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (5, 11, 17)
        );
    }

    #[test]
    fn pipfile_lock_packages_and_python_version() {
        let t = r#"{
  "_meta": { "requires": { "python_version": "3.8" } },
  "default": { "django": { "version": "==4.2.16" }, "x": { "version": "~=1.0" }, "git": { "git": "https://x" } },
  "develop": { "pytest": { "version": "== 7.0" } }
}"#;
        let f = run("Pipfile.lock", t);
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.name.as_str(),
                    f.version.as_deref().unwrap(),
                    f.source,
                    f.optional
                ))
                .collect::<Vec<_>>(),
            [
                ("python", "3.8", Source::Lock, false),
                ("django", "4.2.16", Source::Lock, true),
                ("pytest", "7.0", Source::Lock, true)
            ]
        );
        assert_eq!(f[0].product.as_deref(), Some("python"));
        assert_eq!(f[0].context, "Pipfile.lock python_version 3.8");
        assert_eq!(f[1].context, "Pipfile.lock default.django 4.2.16");
        let r = f[1].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 41, 47)
        );
        assert_eq!(f[2].context, "Pipfile.lock develop.pytest 7.0");
    }

    #[test]
    fn pipfile_lock_errors_and_shapes() {
        assert!(try_run("Pipfile.lock", "{").is_err());
        assert!(run("Pipfile.lock", "[]").is_empty());
        assert!(run(
            "Pipfile.lock",
            "{\"_meta\": {\"requires\": {\"python_version\": \"x\"}}}"
        )
        .is_empty());
        let t = "{\"default\":{\"a\":{\"version\":\"==1.0\"},\"a\":{\"version\":\"==2.0\"}}}";
        assert_eq!(names(&run("Pipfile.lock", t)), [("a", "1.0"), ("a", "1.0")]);
    }

    #[test]
    fn pipfile_lock_non_ascii_crlf() {
        let t = "{\r\n  \"é😀\": 1, \"default\": {\"django\": {\"version\": \"==4.2\"}}\r\n}";
        let f = run("Pipfile.lock", t);
        let r = f[0].range;
        // `  "é😀": 1, "default": {"django": {"version": "==` is 49 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 49, 52)
        );
    }

    #[test]
    fn requirements_pinned_only_with_comments_extras_and_markers() {
        let f = run(
            "requirements.txt",
            "# deps\nDjango[argon2]==4.2.16 ; python_version >= \"3.8\"\nrequests>=2\n-r other.txt\n",
        );
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.name.as_str(),
                    f.version.as_deref().unwrap(),
                    f.range.start.line
                ))
                .collect::<Vec<_>>(),
            [("Django", "4.2.16", 1)]
        );
        assert_eq!(f[0].context, "requirements.txt Django==4.2.16");
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (16, 22));
    }

    #[test]
    fn requirements_lookahead_cases() {
        let t = "a==1.0\nb == 2.0 # c\nc===3.0,\nd==4.0.post1\ne==5.0*\nf==6.0rc1+x\n  g==7.0\t\nh==8.0;x\n";
        let f = run("requirements-dev.txt", t);
        assert_eq!(
            names(&f),
            [
                ("a", "1.0"),
                ("b", "2.0"),
                ("c", "3.0"),
                ("d", "4.0.post1"),
                ("f", "6.0rc1+x"),
                ("g", "7.0"),
                ("h", "8.0")
            ]
        );
        assert_eq!(f[0].context, "requirements-dev.txt a==1.0");
    }

    #[test]
    fn requirements_crlf_and_non_ascii_lines() {
        let t = "# é😀\r\n\u{a0}Django==4.2.16\r\n";
        let f = run("requirements.txt", t);
        // U+00A0 is whitespace for `\s`; the version starts after `\u{a0}Django==`
        assert_eq!(f[0].range.start.line, 1);
        assert_eq!(f[0].range.start.character, 9);
    }

    #[test]
    fn poetry_lock_anchors_to_pyproject_dependency_line() {
        let py = "[tool.poetry]\nname = \"x\"\n\n[tool.poetry.dependencies]\npython = \"^3.9\"\nDjango = \"^4.2\"\n";
        let f = run_with(
            "poetry.lock",
            "[[package]]\nname = \"django\"\nversion = \"4.2.16\"\n",
            &files(&[("pyproject.toml", py)]),
        );
        let a = f[0].anchor.as_ref().unwrap();
        assert_eq!(a.file, "pyproject.toml");
        assert_eq!(a.range.start.line, 5);
        assert_eq!((a.range.start.character, a.range.end.character), (0, 6));
    }

    #[test]
    fn uv_lock_anchors_to_a_sibling_requirements_file() {
        let f = run_with(
            "sub/uv.lock",
            "[[package]]\nname = \"django\"\nversion = \"4.2.16\"\n",
            &files(&[("sub/requirements.txt", "# x\ndjango==4.2.16\n")]),
        );
        let a = f[0].anchor.as_ref().unwrap();
        assert_eq!(a.file, "sub/requirements.txt");
        assert_eq!(a.range.start.line, 1);
        // pyproject.toml wins over requirements.txt
        let f = run_with(
            "uv.lock",
            "[[package]]\nname = \"django\"\nversion = \"4.2.16\"\n",
            &files(&[
                ("requirements.txt", "django==4.2.16\n"),
                (
                    "pyproject.toml",
                    "[project]\ndependencies = [\"Django>=4\"]\n",
                ),
            ]),
        );
        assert_eq!(f[0].anchor.as_ref().unwrap().file, "pyproject.toml");
        // not declared anywhere
        let f = run_with(
            "uv.lock",
            "[[package]]\nname = \"zzz\"\nversion = \"1.0\"\n",
            &files(&[("requirements.txt", "django==4.2.16\n")]),
        );
        assert!(f[0].anchor.is_none());
    }
}
