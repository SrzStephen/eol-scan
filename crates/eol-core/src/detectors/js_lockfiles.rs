//! Port of `detectors/js-lockfiles.ts`: `package-lock.json` / `npm-shrinkwrap.json`, `yarn.lock`
//! (classic and berry) and `pnpm-lock.yaml`. Findings point at the lock entry and carry an
//! `anchor` on the dependency in the sibling `package.json`.

use std::collections::{HashMap, HashSet};

use super::jsonc::Node;
use super::types::{Anchor, DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::json_deps::parse_checked;
use super::util::line_index::LineIndex;
use super::util::manifest_anchor::{ManifestAnchors, ManifestKind};
use super::util::{base_name, dir_of, is_js_ws, join_path, js_trim, re, FnDetector};
use crate::types::{Ecosystem, Range, Source};
use crate::yaml::{key_string, parse_yaml, ScalarKind};

/// Drops pnpm peer suffixes: `15.2.10(rxjs@7.8.1)` and `1.0.0_peer@1`.
fn strip_peers(v: &str) -> String {
    let a = re!(r"\(.*$").replace(v, "");
    re!(r"_.*$").replace(&a, "").into_owned()
}

#[allow(clippy::too_many_arguments)]
fn lock_finding(
    detector: &str,
    file: &SourceFile,
    anchors: &mut ManifestAnchors,
    name: &str,
    raw: &str,
    version: &str,
    range: Range,
    manifest: &str,
    entry: &str,
) -> Finding {
    let mut f = Finding::new(
        detector,
        Ecosystem::Npm,
        name,
        raw,
        Source::Lock,
        &file.path,
        range,
        format!("{} {entry} {raw}", base_name(&file.path)),
    );
    f.version = Some(version.to_string());
    f.optional = true;
    f.anchor = anchors
        .anchor(manifest, name, ManifestKind::JsonDeps)
        .map(|range| Anchor {
            file: manifest.to_string(),
            range,
        });
    f
}

fn starts_with_digit(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_digit)
}

/// Lock entries to look at: (package name, label for the context, node of the `version` member
/// of the first entry with that key — `findNodeAtLocation` semantics).
fn lock_entries(root: &Node) -> Vec<(String, String, Option<&Node>)> {
    let mut out = Vec::new();
    let mut first: HashMap<&str, Option<&Node>> = HashMap::new();
    if let Some(pk) = root.get("packages").and_then(Node::as_object) {
        for (key, val) in pk {
            let version = *first.entry(key).or_insert_with(|| val.get("version"));
            if let Some(m) = re!(r"^node_modules/((?:@[^/]+/)?[^/]+)$").captures(key) {
                out.push((m[1].to_string(), key.clone(), version));
            }
        }
    } else if let Some(deps) = root.get("dependencies").and_then(Node::as_object) {
        for (key, val) in deps {
            let version = *first.entry(key).or_insert_with(|| val.get("version"));
            out.push((key.clone(), key.clone(), version));
        }
    }
    out
}

fn package_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let root = parse_checked(&file.text)?;
    if root.as_object().is_none() {
        return Ok(vec![]);
    }
    let manifest = join_path(dir_of(&file.path), "package.json");
    let mut anchors = ManifestAnchors::new(ctx);
    let wanted: Option<HashSet<String>> = anchors
        .direct_deps(&manifest)
        .map(|d| d.keys().cloned().collect());
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for (name, label, v) in lock_entries(&root) {
        if wanted.as_ref().is_some_and(|w| !w.contains(&name)) {
            continue;
        }
        let Some(v) = v else { continue };
        let Some(version) = v.as_str().filter(|s| starts_with_digit(s)) else {
            continue;
        };
        out.push(lock_finding(
            "package-lock",
            file,
            &mut anchors,
            &name,
            version,
            version,
            ix.range(v.start + 1, v.end - 1),
            &manifest,
            &label,
        ));
    }
    Ok(out)
}

/// Package name of a yarn spec such as `@angular/core@npm:^15.0.0`, with the range after it.
fn split_spec(spec: &str) -> Option<(&str, &str)> {
    let first = spec.chars().next()?.len_utf8();
    let at = first + spec.get(first..)?.find('@')?;
    Some((&spec[..at], &spec[at + 1..]))
}

fn starts_with_ws(s: &str) -> bool {
    s.chars().next().is_some_and(is_js_ws)
}

fn yarn_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let manifest = join_path(dir_of(&file.path), "package.json");
    let mut anchors = ManifestAnchors::new(ctx);
    let direct: Option<HashMap<String, String>> = anchors
        .direct_deps(&manifest)
        .map(|d| d.iter().map(|(k, v)| (k.clone(), v.1.clone())).collect());
    let ix = LineIndex::new(&file.text);
    let n = ix.line_count();
    let line = |i: usize| ix.line(i).unwrap_or("");
    let version_re = re!(r#"^\s+version:?\s+"?([^"\s]+)"?\s*$"#);
    let mut out = Vec::new();
    for i in 0..n {
        let head = line(i);
        if head.is_empty() || starts_with_ws(head) || head.starts_with('#') {
            continue;
        }
        let Some(head) = head.strip_suffix(':') else {
            continue;
        };
        let parsed: Vec<(&str, &str)> = head
            .split(',')
            .map(|s| {
                let s = js_trim(s);
                let s = s.strip_prefix('"').unwrap_or(s);
                s.strip_suffix('"').unwrap_or(s)
            })
            .filter(|s| !s.is_empty())
            .filter_map(split_spec)
            .collect();
        let Some(&(first_name, _)) = parsed.first() else {
            continue;
        };
        if parsed.iter().any(|(_, r)| r.starts_with("workspace:")) {
            continue;
        }
        let mut found = None;
        let mut j = i + 1;
        while j < n && starts_with_ws(line(j)) {
            if let Some(m) = version_re.captures(line(j)) {
                found = Some((m[1].to_string(), j));
                break;
            }
            j += 1;
        }
        let Some((raw, vline)) = found else { continue };
        if let Some(direct) = &direct {
            let Some(dep) = direct.get(first_name) else {
                continue;
            };
            let npm = format!("npm:{dep}");
            if !parsed.iter().any(|(_, r)| r == dep || *r == npm) {
                continue;
            }
        }
        let Some(range) = ix.find_on_line(vline, &raw, 0) else {
            continue;
        };
        out.push(lock_finding(
            "yarn-lock",
            file,
            &mut anchors,
            first_name,
            &raw,
            &raw,
            range,
            &manifest,
            first_name,
        ));
    }
    Ok(out)
}

fn pnpm_lock(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let doc = parse_yaml(&file.text)?;
    let Some(root) = doc.documents.first() else {
        return Ok(vec![]);
    };
    let mut importers: Vec<(String, &crate::yaml::YamlNode)> = Vec::new();
    match root.get("importers").and_then(|i| i.as_map()) {
        Some(items) => {
            for (k, v) in items {
                importers.push((key_string(k), v));
            }
        }
        // lockfile v5/v6: the root importer is the document itself
        None => importers.push((".".to_string(), root)),
    }
    let mut anchors = ManifestAnchors::new(ctx);
    let mut out = Vec::new();
    for (importer, node) in importers {
        if node.as_map().is_none() {
            continue;
        }
        let base_dir = if importer == "." {
            dir_of(&file.path).to_string()
        } else {
            join_path(dir_of(&file.path), &importer)
        };
        let manifest = join_path(&base_dir, "package.json");
        for section in ["dependencies", "devDependencies"] {
            let Some(deps) = node.get(section).and_then(|d| d.as_map()) else {
                continue;
            };
            for (k, val) in deps {
                if k.as_scalar().is_none() {
                    continue;
                }
                let name = key_string(k);
                let v = if val.as_map().is_some() {
                    val.get("version")
                } else {
                    Some(val)
                };
                let Some(scalar) = v.and_then(|v| v.as_scalar()) else {
                    continue;
                };
                let Some(range) = scalar.range else { continue };
                if scalar.kind != ScalarKind::Str {
                    continue;
                }
                let raw = &scalar.value;
                let version = strip_peers(raw);
                if !starts_with_digit(&version) {
                    continue; // link:, file:, alias and git references
                }
                out.push(lock_finding(
                    "pnpm-lock",
                    file,
                    &mut anchors,
                    &name,
                    raw,
                    &version,
                    range,
                    &manifest,
                    &format!("{importer} {section}.{name}"),
                ));
            }
        }
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![
        Box::new(FnDetector {
            id: "package-lock",
            globs: &["**/package-lock.json", "**/npm-shrinkwrap.json"],
            examples: &["package-lock.json", "npm-shrinkwrap.json"],
            f: package_lock,
        }),
        Box::new(FnDetector {
            id: "yarn-lock",
            globs: &["**/yarn.lock"],
            examples: &["yarn.lock"],
            f: yarn_lock,
        }),
        Box::new(FnDetector {
            id: "pnpm-lock",
            globs: &["**/pnpm-lock.yaml"],
            examples: &["pnpm-lock.yaml"],
            f: pnpm_lock,
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detectors::testutil::*;

    const PKG: &str = "{\n  \"dependencies\": {\n    \"@angular/core\": \"^15.0.0\"\n  }\n}\n";

    fn summary(f: &[Finding]) -> Vec<(String, String)> {
        f.iter()
            .map(|f| (f.name.clone(), f.version.clone().unwrap()))
            .collect()
    }

    fn s(a: &str, b: &str) -> (String, String) {
        (a.to_string(), b.to_string())
    }

    #[test]
    fn package_lock_v3_uses_top_level_node_modules_entries_only() {
        let lock = r#"{
  "lockfileVersion": 3,
  "packages": {
    "": {},
    "node_modules/@angular/core": { "version": "15.2.10" },
    "node_modules/x/node_modules/@angular/core": { "version": "14.0.0" }
  }
}"#;
        let f = run_with("package-lock.json", lock, &files(&[("package.json", PKG)]));
        assert_eq!(summary(&f), [s("@angular/core", "15.2.10")]);
        assert_eq!(f[0].source, Source::Lock);
        assert!(f[0].optional);
        assert_eq!(f[0].ecosystem, Ecosystem::Npm);
        assert_eq!(f[0].raw_version, "15.2.10");
        assert_eq!(
            f[0].context,
            "package-lock.json node_modules/@angular/core 15.2.10"
        );
        let a = f[0].anchor.as_ref().unwrap();
        assert_eq!(a.file, "package.json");
        assert_eq!(a.range.start.line, 2);
        // the anchor is the manifest version string `^15.0.0`
        assert_eq!((a.range.start.character, a.range.end.character), (22, 29));
    }

    #[test]
    fn package_lock_v1_dependencies_map() {
        let p = r#"{"dependencies":{"@angular/core":"^15.0.0","rxjs":"~7.8.0"}}"#;
        let lock = r#"{"lockfileVersion":1,"dependencies":{
 "@angular/core":{"version":"15.2.10","dependencies":{"tslib":{"version":"2.0.0"}}},
 "rxjs":{"version":"7.8.1"},"tslib":{"version":"2.6.2"}}}"#;
        let f = run_with(
            "sub/package-lock.json",
            lock,
            &files(&[("sub/package.json", p)]),
        );
        assert_eq!(
            summary(&f),
            [s("@angular/core", "15.2.10"), s("rxjs", "7.8.1")]
        );
        assert_eq!(f[1].anchor.as_ref().unwrap().file, "sub/package.json");
    }

    #[test]
    fn no_package_json_means_no_anchor_and_range_on_the_lock_entry() {
        let lock = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {\n    \"node_modules/@angular/core\": {\n      \"version\": \"15.2.10\"\n    }\n  }\n}\n";
        let f = run("package-lock.json", lock);
        assert_eq!(f.len(), 1);
        assert!(f[0].anchor.is_none());
        assert_eq!((f[0].range.start.line, f[0].range.end.line), (4, 4));
        assert_eq!(
            (f[0].range.start.character, f[0].range.end.character),
            (18, 25)
        );
    }

    #[test]
    fn invalid_or_non_semver_entries() {
        let lock = r#"{"packages":{"node_modules/a":{"version":"file:../a"},"node_modules/b":{"version":5},"node_modules/c":{},"node_modules/d":"x","node_modules/e":{"version":"1.0.0"},"other/f":{"version":"2.0.0"}}}"#;
        assert_eq!(summary(&run("package-lock.json", lock)), [s("e", "1.0.0")]);
        assert!(run("package-lock.json", "[1]").is_empty());
        assert!(run("package-lock.json", "{}").is_empty());
        // `packages` that is not an object falls back to `dependencies`
        let lock = r#"{"packages":[],"dependencies":{"x":{"version":"3.0.0"}}}"#;
        assert_eq!(summary(&run("package-lock.json", lock)), [s("x", "3.0.0")]);
    }

    #[test]
    fn duplicate_keys_repeat_the_first_entry_like_ts() {
        let lock = r#"{"packages":{"node_modules/a":{"version":"1.0.0"},"node_modules/a":{"version":"2.0.0"}}}"#;
        let f = run("package-lock.json", lock);
        assert_eq!(summary(&f), [s("a", "1.0.0"), s("a", "1.0.0")]);
        assert_eq!(f[0].range, f[1].range);
    }

    #[test]
    fn invalid_json_is_an_error() {
        let e = try_run("package-lock.json", "{\"packages\": {").unwrap_err();
        assert!(e.message.starts_with("Invalid JSON"), "{}", e.message);
        assert!(try_run("package-lock.json", "").is_err());
        assert!(try_run("package-lock.json", "{\"a\":1,}").is_err());
    }

    #[test]
    fn package_lock_non_ascii_crlf_columns() {
        let lock = "{\r\n  \"name\": \"é😀\", \"packages\": {\"node_modules/a\": {\"version\": \"1.0.0\"}}\r\n}";
        let f = run("package-lock.json", lock);
        let r = f[0].range;
        // `  "name": "é😀", "packages": {"node_modules/a": {"version": "` is 61 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 61, 66)
        );
    }

    #[test]
    fn package_lock_in_a_workspaces_root_keeps_member_deps() {
        let root = "{\n  \"workspaces\": [\"packages/*\"],\n  \"devDependencies\": {\n    \"typescript\": \"^5.0.0\"\n  }\n}\n";
        let lock = r#"{"lockfileVersion":3,"packages":{"":{},"node_modules/@angular/core":{"version":"15.2.10"},"node_modules/typescript":{"version":"5.4.5"}}}"#;
        let f = run_with("package-lock.json", lock, &files(&[("package.json", root)]));
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.name.as_str(),
                    f.anchor
                        .as_ref()
                        .map(|a| (a.file.as_str(), a.range.start.line))
                ))
                .collect::<Vec<_>>(),
            [
                ("@angular/core", None),
                ("typescript", Some(("package.json", 3)))
            ]
        );
    }

    #[test]
    fn a_non_object_package_json_filters_everything() {
        let lock = r#"{"packages":{"node_modules/a":{"version":"1.0.0"}}}"#;
        let ctx = files(&[("package.json", "[]")]);
        assert!(run_with("package-lock.json", lock, &ctx).is_empty());
        let ctx = files(&[("package.json", "{broken")]);
        assert_eq!(run_with("package-lock.json", lock, &ctx).len(), 1);
    }

    #[test]
    fn yarn_lock_classic_and_berry() {
        let f = run(
            "yarn.lock",
            "\"@angular/core@^15.0.0\":\n  version \"15.2.10\"\n",
        );
        assert_eq!(summary(&f), [s("@angular/core", "15.2.10")]);
        assert_eq!(f[0].source, Source::Lock);
        assert_eq!(f[0].context, "yarn.lock @angular/core 15.2.10");
        assert_eq!(
            (
                f[0].range.start.line,
                f[0].range.start.character,
                f[0].range.end.character
            ),
            (1, 11, 18)
        );
        let f = run(
            "yarn.lock",
            "\"@angular/core@npm:^15.0.0\":\n  version: 15.2.10\n",
        );
        assert_eq!(summary(&f), [s("@angular/core", "15.2.10")]);
    }

    #[test]
    fn yarn_lock_is_restricted_to_direct_deps_when_package_json_exists() {
        let lock = "tslib@^2.0.0:\n  version \"2.6.2\"\n\n\"@angular/core@^15.0.0\":\n  version \"15.2.10\"\n";
        let f = run_with("yarn.lock", lock, &files(&[("package.json", PKG)]));
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.name.as_str(),
                    f.range.start.line,
                    f.anchor.as_ref().map(|a| a.range.start.line)
                ))
                .collect::<Vec<_>>(),
            [("@angular/core", 4, Some(2))]
        );
        // the spec must match the declared range exactly (or its `npm:` form)
        let lock = "\"@angular/core@^14.0.0\":\n  version \"14.1.0\"\n";
        assert!(run_with("yarn.lock", lock, &files(&[("package.json", PKG)])).is_empty());
        let lock = "\"@angular/core@npm:^15.0.0\":\n  version: 15.2.10\n";
        assert_eq!(
            run_with("yarn.lock", lock, &files(&[("package.json", PKG)])).len(),
            1
        );
    }

    #[test]
    fn yarn_lock_in_a_workspaces_root_keeps_member_deps() {
        let root = "{\n  \"workspaces\": [\"packages/*\"],\n  \"devDependencies\": {\n    \"typescript\": \"^5.0.0\"\n  }\n}\n";
        let lock = "\"@angular/core@^15.0.0\":\n  version \"15.2.10\"\n\ntypescript@^5.0.0:\n  version \"5.4.5\"\n";
        let f = run_with("yarn.lock", lock, &files(&[("package.json", root)]));
        assert_eq!(
            f.iter()
                .map(|f| (f.name.as_str(), f.anchor.as_ref().map(|a| a.file.as_str())))
                .collect::<Vec<_>>(),
            [
                ("@angular/core", None),
                ("typescript", Some("package.json"))
            ]
        );
    }

    #[test]
    fn yarn_lock_skips_workspace_comments_and_entries_without_version() {
        let lock = "# yarn lockfile v1\n\n\"a@workspace:packages/a\":\n  version: 0.0.0-use.local\n\nb@^1.0.0:\n  resolved \"x\"\n\nc@^1.0.0, c@^1.1.0:\n  version \"1.1.5\"\n\n\"@scope@\":\n  version \"9\"\n";
        let f = run("yarn.lock", lock);
        assert_eq!(summary(&f), [s("c", "1.1.5"), s("@scope", "9")]);
    }

    #[test]
    fn yarn_lock_crlf_bom_and_non_ascii() {
        let lock = "\u{feff}# é😀\r\nfoo@^1.0.0:\r\n\tversion \"1.2.3\"\r\n";
        let f = run("yarn.lock", lock);
        // the BOM makes line 0 start with a (JS) whitespace char, but it is a comment anyway
        assert_eq!(summary(&f), [s("foo", "1.2.3")]);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 10, 15)
        );
        // a BOM before the first head line makes it look indented, as in TS
        assert!(run("yarn.lock", "\u{feff}foo@^1.0.0:\n  version \"1.2.3\"\n").is_empty());
    }

    #[test]
    fn pnpm_lock_v9_importers() {
        let t = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@angular/core':\n        specifier: ^15.0.0\n        version: 15.2.10(rxjs@7.8.1)\n";
        let f = run("pnpm-lock.yaml", t);
        assert_eq!(summary(&f), [s("@angular/core", "15.2.10")]);
        assert_eq!(f[0].raw_version, "15.2.10(rxjs@7.8.1)");
        assert_eq!(
            f[0].context,
            "pnpm-lock.yaml . dependencies.@angular/core 15.2.10(rxjs@7.8.1)"
        );
        assert_eq!(f[0].range.start.line, 6);
        assert_eq!(f[0].range.start.character, 17);
    }

    #[test]
    fn pnpm_lock_importer_anchors_to_its_own_package_json() {
        let t = "lockfileVersion: '9.0'\nimporters:\n  packages/a:\n    dependencies:\n      '@angular/core':\n        specifier: ^15.0.0\n        version: 15.2.10\n";
        let f = run_with(
            "pnpm-lock.yaml",
            t,
            &files(&[("packages/a/package.json", PKG)]),
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].range.start.line, 6);
        let a = f[0].anchor.as_ref().unwrap();
        assert_eq!(
            (a.file.as_str(), a.range.start.line),
            ("packages/a/package.json", 2)
        );
    }

    #[test]
    fn pnpm_lock_v6_root_and_skipped_references() {
        let t = "lockfileVersion: '6.0'\ndependencies:\n  a:\n    specifier: 1.x\n    version: 1.2.3_peer@1\n  b:\n    version: link:../b\n  c: 2.0.0\n  d:\n    version: 3\ndevDependencies:\n  e:\n    version: \"4.0.0\"\n";
        let f = run("pnpm-lock.yaml", t);
        assert_eq!(
            summary(&f),
            [s("a", "1.2.3"), s("c", "2.0.0"), s("e", "4.0.0")]
        );
        // quotes are excluded from the range
        let r = f[2].range;
        assert_eq!((r.start.character, r.end.character), (14, 19));
    }

    #[test]
    fn pnpm_lock_invalid_yaml_is_an_error_and_empty_is_fine() {
        assert!(try_run("pnpm-lock.yaml", "a: [\n").is_err());
        assert!(run("pnpm-lock.yaml", "").is_empty());
        assert!(run("pnpm-lock.yaml", "- a\n- b\n").is_empty());
    }

    #[test]
    fn strip_peers_and_split_spec() {
        assert_eq!(strip_peers("15.2.10(rxjs@7.8.1)"), "15.2.10");
        assert_eq!(strip_peers("1.0.0_peer@1"), "1.0.0");
        assert_eq!(
            split_spec("@angular/core@npm:^1"),
            Some(("@angular/core", "npm:^1"))
        );
        assert_eq!(split_spec("a@1"), Some(("a", "1")));
        assert_eq!(split_spec("@a"), None);
        assert_eq!(split_spec(""), None);
    }
}
