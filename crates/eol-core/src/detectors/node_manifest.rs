//! Port of `detectors/node-manifest.ts`: `package.json` engines and dependencies.

use super::types::{DetectContext, DetectResult, Detector, SourceFile};
use super::util::json_deps::{json_entries, range_finding, EntryKind};
use super::util::line_index::LineIndex;
use super::util::{is_js_ws, js_trim, FnDetector};
use crate::ranges::RangeFlavor;
use crate::types::Ecosystem;

/// TS `NOT_A_RANGE = /^(?:[a-z][a-z0-9+.-]*:|\.{1,2}\/|~\/|[^@\s]+\/[^@\s]+$)/i`:
/// `workspace:`, `file:`, `link:`, `git+`, `http(s):`, `npm:` aliases and `user/repo` or `./path`
/// specifiers are not version ranges. (`/i` is ASCII-only here, as in a non-unicode JS regex.)
fn not_a_range(s: &str) -> bool {
    let b = s.as_bytes();
    // `[a-z][a-z0-9+.-]*:`
    if b.first().is_some_and(u8::is_ascii_alphabetic) {
        let end = b
            .iter()
            .position(|&c| !(c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-')))
            .unwrap_or(b.len());
        if b.get(end) == Some(&b':') {
            return true;
        }
    }
    if s.starts_with("./") || s.starts_with("../") || s.starts_with("~/") {
        return true;
    }
    // `[^@\s]+\/[^@\s]+$`: the whole string is free of `@` and whitespace and has a `/` that is
    // neither its first nor its last character.
    if s.chars().any(|c| c == '@' || is_js_ws(c)) {
        return false;
    }
    let n = s.chars().count();
    s.chars()
        .enumerate()
        .any(|(i, c)| c == '/' && i >= 1 && i + 2 <= n)
}

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for e in json_entries(&file.text, &["engines", "dependencies", "devDependencies"])? {
        if e.section == "engines" {
            if e.name == "node" {
                out.push(range_finding(
                    "package-json",
                    &file.path,
                    &ix,
                    &e,
                    RangeFlavor::Npm,
                    EntryKind {
                        ecosystem: Ecosystem::Runtime,
                        product: Some("nodejs"),
                        name: Some("node"),
                    },
                    "package.json",
                ));
            }
        } else if !not_a_range(js_trim(&e.raw)) {
            out.push(range_finding(
                "package-json",
                &file.path,
                &ix,
                &e,
                RangeFlavor::Npm,
                EntryKind {
                    ecosystem: Ecosystem::Npm,
                    product: None,
                    name: None,
                },
                "package.json",
            ));
        }
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "package-json",
        globs: &["**/package.json"],
        examples: &["package.json"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use super::not_a_range;
    use crate::detectors::testutil::*;
    use crate::types::Ecosystem;

    #[test]
    fn engines_node_and_dependencies() {
        let t = "{\n  \"engines\": { \"node\": \">=16\" },\n  \"dependencies\": { \"@angular/core\": \"^15.2.0\", \"left-pad\": \"1.3.0\" },\n  \"devDependencies\": { \"electron\": \"~22.0.0\" }\n}\n";
        let f = run("package.json", t);
        let got: Vec<_> = f
            .iter()
            .map(|f| {
                (
                    f.ecosystem,
                    f.name.as_str(),
                    f.product.as_deref(),
                    f.version.as_deref(),
                    f.optional,
                    f.range.start.line,
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (
                    Ecosystem::Runtime,
                    "node",
                    Some("nodejs"),
                    Some("16.0.0"),
                    false,
                    1
                ),
                (
                    Ecosystem::Npm,
                    "@angular/core",
                    None,
                    Some("15.2.0"),
                    true,
                    2
                ),
                (Ecosystem::Npm, "left-pad", None, Some("1.3.0"), true, 2),
                (Ecosystem::Npm, "electron", None, Some("22.0.0"), true, 3),
            ]
        );
    }

    #[test]
    fn source_context_and_range() {
        let f = run("package.json", "{\"engines\":{\"node\":\">=16\"}}");
        assert_eq!(f[0].source, crate::types::Source::Range);
        assert_eq!(f[0].context, "package.json engines.node >=16");
        assert_eq!(f[0].raw_version, ">=16");
        assert_eq!(
            (f[0].range.start.character, f[0].range.end.character),
            (20, 24)
        );
        assert_eq!(f[0].detector, "package-json");
    }

    #[test]
    fn non_range_specifiers_are_skipped() {
        let t = "{\"dependencies\":{\"local-pkg\":\"workspace:*\",\"file-pkg\":\"file:../x\",\"git-pkg\":\"git+https://github.com/x/y.git\",\"gh\":\"user/repo\",\"rel\":\"./x\",\"home\":\"~/x\",\"alias\":\"npm:foo@1\",\"left-pad\":\"1.3.0\"}}";
        let names: Vec<_> = run("package.json", t).into_iter().map(|f| f.name).collect();
        assert_eq!(names, ["left-pad"]);
    }

    #[test]
    fn not_a_range_matches_the_ts_regex() {
        for s in [
            "workspace:*",
            "A:b",
            "a/b",
            "a//",
            "../x",
            "~/x",
            "x+y.z-1:",
        ] {
            assert!(not_a_range(s), "{s}");
        }
        for s in [
            "^1.0.0", "1.x", "", "/a", "a/", "a/b@1", "a /b", "~1.2", "*", "1:2", "é:x",
        ] {
            assert!(!not_a_range(s), "{s}");
        }
    }

    #[test]
    fn unparseable_range_has_no_version() {
        let f = run("package.json", "{\"engines\":{\"node\":\"<20\"}}");
        assert_eq!(f[0].version, None);
    }

    #[test]
    fn malformed_json_is_an_error() {
        let e = try_run("package.json", "{\"engines\": {\"node\": \">=16\"").unwrap_err();
        assert!(e.message.starts_with("Invalid JSON"), "{}", e.message);
        // a trailing comma is an error for package.json (jsonc-parser defaults)
        assert!(try_run("package.json", "{\"dependencies\": {\"a\": \"1\",}}").is_err());
        assert!(try_run("package.json", "").is_err());
    }

    #[test]
    fn peer_optional_and_non_object_sections_are_ignored() {
        let t = "{\"peerDependencies\":{\"react\":\"^17.0.0\"},\"optionalDependencies\":{\"fsevents\":\"2.3.0\"},\"dependencies\":[1],\"engines\":{\"node\":5}}";
        assert!(run("package.json", t).is_empty());
        assert!(run("package.json", "[1]").is_empty());
        assert!(run("package.json", "\"x\"").is_empty());
    }

    #[test]
    fn first_section_property_wins() {
        let t = "{\"dependencies\":{\"a\":\"1.0.0\"},\"dependencies\":{\"b\":\"2.0.0\"}}";
        let names: Vec<_> = run("package.json", t).into_iter().map(|f| f.name).collect();
        assert_eq!(names, ["a"]);
    }

    #[test]
    fn crlf_bom_tabs_and_non_ascii_columns() {
        let t = "\u{feff}{\r\n\t\"description\": \"é😀\", \"dependencies\": {\"x\": \"^1.0.0\"}\r\n}\r\n";
        let f = run("package.json", t);
        let r = f[0].range;
        // tab (1) + `"description": "é😀", "dependencies": {"x": "` = 46 UTF-16 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 46, 52)
        );
    }

    #[test]
    fn escaped_string_range_covers_the_source_span() {
        let f = run("package.json", "{\"dependencies\":{\"x\":\"\\u0031.0.0\"}}");
        assert_eq!(f[0].raw_version, "1.0.0");
        assert_eq!(f[0].range.end.character - f[0].range.start.character, 10);
    }
}
