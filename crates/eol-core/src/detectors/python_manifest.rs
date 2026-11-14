//! Port of `detectors/python-manifest.ts`: `pyproject.toml` (`requires-python`, PEP 621
//! `dependencies`, `[tool.poetry.dependencies]`).
//!
//! The TOML itself is parsed with the `toml` crate; positions come from scanning the source
//! lines, exactly like the TS detector (so a value is only reported when it is found verbatim on
//! its line).

use std::collections::HashMap;

use toml::Value;

use super::types::{DetectContext, DetectError, DetectResult, Detector, Finding, SourceFile};
use super::util::line_index::LineIndex;
use super::util::{is_js_ws, js_re, js_trim, re, FnDetector};
use crate::ranges::{lower_bound, RangeFlavor};
use crate::types::{Ecosystem, Range, Source};

/// TS `sectionOf`: the (normalised) table name when `line` is a `[table]` / `[[table]]` header.
fn section_of(line: &str) -> Option<String> {
    let m = re!(r"^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$").captures(line)?;
    let dotted = re!(r"\s*\.\s*").replace_all(&m[1], ".");
    Some(dotted.replace('"', ""))
}

/// Keys the index lookup handles; others take the TS regex path.
fn is_plain_key(k: &str) -> bool {
    !k.is_empty()
        && k.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Leading key of a `key = value` line, as TS `^\s*(?:"k"|'k'|k)\s*=` sees it for a plain `k`.
fn line_key(line: &str) -> Option<&str> {
    let t = line.trim_start_matches(is_js_ws);
    let (token, rest) = match t.chars().next()? {
        q @ ('"' | '\'') => {
            let inner = &t[1..];
            let end = inner.find(q)?;
            (&inner[..end], &inner[end + 1..])
        }
        _ => {
            let end = t.find(|c: char| is_js_ws(c) || c == '=')?;
            (&t[..end], &t[end..])
        }
    };
    rest.trim_start_matches(is_js_ws)
        .starts_with('=')
        .then_some(token)
}

/// TS `keyLine(section, key)`: the first `key =` line inside the named table. Lookups of plain
/// keys go through an index built once (TS rescans every line per call, which is quadratic).
struct KeyLines<'a> {
    lines: Vec<&'a str>,
    sections: Vec<Option<String>>,
    first: HashMap<(String, String), usize>,
}

impl<'a> KeyLines<'a> {
    fn new(ix: &LineIndex<'a>) -> Self {
        let lines: Vec<&str> = (0..ix.line_count())
            .map(|i| ix.line(i).unwrap_or(""))
            .collect();
        let sections: Vec<Option<String>> = lines.iter().map(|l| section_of(l)).collect();
        let mut first = HashMap::new();
        let mut cur: Option<&String> = None;
        for (i, (l, s)) in lines.iter().zip(&sections).enumerate() {
            match s {
                Some(_) => cur = s.as_ref(),
                None => {
                    if let (Some(section), Some(key)) = (cur, line_key(l)) {
                        first.entry((section.clone(), key.to_string())).or_insert(i);
                    }
                }
            }
        }
        KeyLines {
            lines,
            sections,
            first,
        }
    }

    fn line(&self, i: usize) -> &str {
        self.lines.get(i).copied().unwrap_or("")
    }

    fn key_line(&self, section: &str, key: &str) -> Option<usize> {
        if is_plain_key(key) {
            return self
                .first
                .get(&(section.to_string(), key.to_string()))
                .copied();
        }
        let esc = regex::escape(key);
        let r = js_re(&format!(r#"^\s*(?:"{esc}"|'{esc}'|{esc})\s*="#));
        let mut cur: Option<&str> = None;
        for (i, l) in self.lines.iter().enumerate() {
            match &self.sections[i] {
                Some(s) => cur = Some(s),
                None => {
                    if cur == Some(section) && r.is_match(l) {
                        return Some(i);
                    }
                }
            }
        }
        None
    }

    /// Byte offset of the first `=` of line `i` (TS `indexOf('=')`, `-1` acts as 0 downstream).
    fn eq_at(&self, i: usize) -> usize {
        self.line(i).find('=').unwrap_or(0)
    }
}

fn emit(
    file: &SourceFile,
    name: &str,
    spec: &str,
    range: Range,
    runtime: bool,
    context: String,
) -> Finding {
    let mut f = Finding::new(
        "pyproject",
        if runtime {
            Ecosystem::Runtime
        } else {
            Ecosystem::Pypi
        },
        if runtime { "python" } else { name },
        spec,
        Source::Range,
        &file.path,
        range,
        context,
    );
    if runtime {
        f.product = Some("python".into());
    } else {
        f.optional = true;
    }
    f.version = lower_bound(spec, RangeFlavor::Pep440);
    f
}

/// PEP 508 requirement to name and the version specifier text (markers and extras removed).
fn parse_requirement(s: &str) -> Option<(&str, &str)> {
    let m =
        re!(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?([^;@()]*)\)?\s*(?:;.*)?$")
            .captures(s)?;
    let spec = js_trim(m.get(2)?.as_str());
    if spec.is_empty() {
        return None;
    }
    Some((m.get(1)?.as_str(), spec))
}

fn table(v: Option<&Value>) -> Option<&toml::Table> {
    v.and_then(Value::as_table)
}

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    // smol-toml accepts a leading BOM; the toml crate does not.
    let body = file.text.strip_prefix('\u{FEFF}').unwrap_or(&file.text);
    let doc: toml::Table = toml::from_str(body).map_err(|e| DetectError {
        message: format!("Invalid pyproject TOML: {}", e.message()),
    })?;
    let ix = LineIndex::new(&file.text);
    let keys = KeyLines::new(&ix);
    let base = "pyproject.toml";
    let mut out = Vec::new();

    let project = table(doc.get("project"));
    if let Some(rp) = project
        .and_then(|p| p.get("requires-python"))
        .and_then(Value::as_str)
    {
        if let Some(l) = keys.key_line("project", "requires-python") {
            if let Some(range) = ix.find_on_line(l, rp, keys.eq_at(l)) {
                out.push(emit(
                    file,
                    "python",
                    rp,
                    range,
                    true,
                    format!("{base} requires-python {rp}"),
                ));
            }
        }
    }

    if let Some(list) = project
        .and_then(|p| p.get("dependencies"))
        .and_then(Value::as_array)
    {
        if let Some(mut line) = keys.key_line("project", "dependencies") {
            for item in list.iter().filter_map(Value::as_str) {
                let Some((name, spec)) = parse_requirement(item) else {
                    continue;
                };
                let end = keys.lines.len().min(line + 200);
                for j in line..end {
                    let l = keys.line(j);
                    let from = if j == line { keys.eq_at(j) } else { 0 };
                    let Some(rel) = l.get(from..).and_then(|s| s.find(item)) else {
                        continue;
                    };
                    let at = from + rel;
                    let name_end = item.find(name).unwrap_or(0) + name.len();
                    let spec_in_item = item
                        .get(name_end..)
                        .and_then(|s| s.find(spec))
                        .map_or(0, |i| name_end + i);
                    if let Some(range) = ix.find_on_line(j, spec, at + spec_in_item) {
                        out.push(emit(
                            file,
                            name,
                            spec,
                            range,
                            false,
                            format!("{base} dependencies {item}"),
                        ));
                    }
                    line = j;
                    break;
                }
            }
        }
    }

    let poetry_deps = table(doc.get("tool"))
        .and_then(|t| table(t.get("poetry")))
        .and_then(|p| table(p.get("dependencies")));
    if let Some(deps) = poetry_deps {
        let section = "tool.poetry.dependencies";
        for (name, v) in deps {
            let spec = match v {
                Value::String(s) => Some(s.as_str()),
                Value::Table(t) => t.get("version").and_then(Value::as_str),
                _ => None,
            };
            let Some(spec) = spec.filter(|s| *s != "*") else {
                continue;
            };
            let range = match keys.key_line(section, name) {
                Some(l) => ix.find_on_line(l, spec, keys.eq_at(l)),
                None => keys
                    .key_line(&format!("{section}.{name}"), "version")
                    .and_then(|vl| ix.find_on_line(vl, spec, keys.eq_at(vl))),
            };
            let Some(range) = range else { continue };
            let is_python = name.to_lowercase() == "python";
            let context = if is_python {
                format!("{base} python {spec}")
            } else {
                format!("{base} {name} {spec}")
            };
            out.push(emit(file, name, spec, range, is_python, context));
        }
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "pyproject",
        globs: &["**/pyproject.toml"],
        examples: &["pyproject.toml"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    fn summary(f: &[crate::detectors::Finding]) -> Vec<(String, Option<String>, u32)> {
        f.iter()
            .map(|f| (f.name.clone(), f.version.clone(), f.range.start.line))
            .collect()
    }

    #[test]
    fn requires_python_pep621_and_poetry() {
        let f = run(
            "pyproject.toml",
            "[project]\nrequires-python = \">=3.8\"\ndependencies = [\"Django>=4.2,<5\"]\n",
        );
        assert_eq!(
            summary(&f),
            [
                ("python".into(), Some("3.8".into()), 1),
                ("Django".into(), Some("4.2".into()), 2)
            ]
        );
        assert_eq!(f[0].product.as_deref(), Some("python"));
        assert!(!f[0].optional && f[1].optional);
        assert_eq!(f[0].context, "pyproject.toml requires-python >=3.8");
        assert_eq!(f[1].context, "pyproject.toml dependencies Django>=4.2,<5");
        assert_eq!(f[1].raw_version, ">=4.2,<5");
        let r = f[1].range;
        assert_eq!((r.start.character, r.end.character), (23, 31));

        let f = run(
            "pyproject.toml",
            "[tool.poetry.dependencies]\npython = \"^3.9\"\ndjango = \"^4.2\"\n",
        );
        assert_eq!(
            summary(&f),
            [
                ("python".into(), Some("3.9".into()), 1),
                ("django".into(), Some("4.2".into()), 2)
            ]
        );
        assert_eq!(f[0].context, "pyproject.toml python ^3.9");
        assert_eq!(f[1].context, "pyproject.toml django ^4.2");
    }

    #[test]
    fn poetry_table_form_uses_the_version_line_and_star_is_skipped() {
        let t = "[tool.poetry.dependencies]\nany = \"*\"\nflask = { version = \"^2.0\", extras = [\"a\"] }\n[tool.poetry.dependencies.requests]\nversion = \"^2.31\"\n";
        let f = run("pyproject.toml", t);
        assert_eq!(
            summary(&f),
            [
                ("flask".into(), Some("2.0".into()), 2),
                ("requests".into(), Some("2.31".into()), 4)
            ]
        );
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (21, 25));
    }

    #[test]
    fn multi_line_arrays_extras_and_markers() {
        let t = "[project]\nname = \"x\"\ndependencies = [\n  \"requests[socks] >= 2.0; python_version > '3'\",\n  \"numpy (>=1.2)\",\n  \"git-dep @ https://x\",\n  \"bare\",\n]\n";
        let f = run("pyproject.toml", t);
        assert_eq!(
            summary(&f),
            [
                ("requests".into(), Some("2.0".into()), 3),
                ("numpy".into(), Some("1.2".into()), 4)
            ]
        );
        assert_eq!(f[0].raw_version, ">= 2.0");
    }

    #[test]
    fn unquoted_and_odd_keys() {
        let t = "[tool.poetry.dependencies]\n\"my.pkg\" = \"^1.0\"\n'other' = '2.0'\n\"we ird\" = \"^3.0\"\n";
        let f = run("pyproject.toml", t);
        assert_eq!(
            f.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
            ["my.pkg", "other", "we ird"]
        );
        assert_eq!(f[2].range.start.line, 3);
    }

    #[test]
    fn only_the_first_dependencies_key_line_counts() {
        // dotted `dependencies = ` lines in other tables must not be picked up
        let t =
            "[tool.other]\ndependencies = [\"zzz>=1\"]\n[project]\ndependencies = [\"aaa>=2\"]\n";
        let f = run("pyproject.toml", t);
        assert_eq!(summary(&f), [("aaa".into(), Some("2".into()), 3)]);
    }

    #[test]
    fn malformed_toml_is_an_error() {
        let e = try_run("pyproject.toml", "[project\nrequires-python = ").unwrap_err();
        assert!(
            e.message.starts_with("Invalid pyproject TOML"),
            "{}",
            e.message
        );
    }

    #[test]
    fn peer_optional_and_group_tables_are_not_scanned() {
        let t = "[project.optional-dependencies]\ndev = [\"pytest>=7.0\"]\n[tool.poetry.group.dev.dependencies]\npytest = \"^7.0\"\n";
        assert!(run("pyproject.toml", t).is_empty());
        assert!(run("pyproject.toml", "").is_empty());
    }

    #[test]
    fn crlf_bom_non_ascii_and_tabs() {
        let t = "\u{feff}# é😀\r\n[project]\r\n\trequires-python = \">=3.9\" # é\r\n";
        let f = run("pyproject.toml", t);
        let r = f[0].range;
        // tab + `requires-python = "` is 20 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 20, 25)
        );
        let t = "[project]\r\ndependencies = [\"é😀>=1\", \"django>=4\"]\r\n";
        let f = run("pyproject.toml", t);
        // `é😀` is not a valid PEP 508 name, django follows `dependencies = ["é😀>=1", "` (33 units)
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].range.start.character, 33);
    }

    #[test]
    fn value_not_found_on_its_line_is_skipped() {
        // the TOML escape makes the source text differ from the parsed string
        let t = "[project]\nrequires-python = \">=3.\\u0038\"\n";
        assert!(run("pyproject.toml", t).is_empty());
    }
}
