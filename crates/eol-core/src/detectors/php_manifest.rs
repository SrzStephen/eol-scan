//! Port of `detectors/php-manifest.ts`: `composer.json` `require` / `require-dev`.

use super::types::{DetectContext, DetectResult, Detector, SourceFile};
use super::util::json_deps::{json_entries, range_finding, EntryKind};
use super::util::line_index::LineIndex;
use super::util::{js_trim, FnDetector};
use crate::ranges::RangeFlavor;
use crate::types::Ecosystem;

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for e in json_entries(&file.text, &["require", "require-dev"])? {
        let kind = if e.name == "php" {
            EntryKind {
                ecosystem: Ecosystem::Runtime,
                product: Some("php"),
                name: None,
            }
        } else if e.name.contains('/') && !js_trim(&e.raw).starts_with("dev-") {
            EntryKind {
                ecosystem: Ecosystem::Composer,
                product: None,
                name: None,
            }
        } else {
            continue;
        };
        out.push(range_finding(
            "composer-json",
            &file.path,
            &ix,
            &e,
            RangeFlavor::Composer,
            kind,
            "composer.json",
        ));
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "composer-json",
        globs: &["**/composer.json"],
        examples: &["composer.json"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn php_and_packages() {
        let f = run(
            "composer.json",
            "{\"require\":{\"php\":\"^8.1\",\"laravel/framework\":\"^10.0\",\"ext-json\":\"*\"}}",
        );
        let got: Vec<_> = f
            .iter()
            .map(|f| (f.name.as_str(), f.version.as_deref()))
            .collect();
        assert_eq!(
            got,
            [("php", Some("8.1")), ("laravel/framework", Some("10.0"))]
        );
        assert_eq!(f[0].product.as_deref(), Some("php"));
        assert!(!f[0].optional && f[1].optional);
        assert_eq!(
            f[1].context,
            "composer.json require.laravel/framework ^10.0"
        );
        assert_eq!(f[1].source, crate::types::Source::Range);
    }

    #[test]
    fn dev_branches_and_require_dev() {
        let t = "{\"require\":{\"a/b\":\" dev-main\"},\"require-dev\":{\"c/d\":\"^1.2\"}}";
        let f = run("composer.json", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].context, "composer.json require-dev.c/d ^1.2");
    }

    #[test]
    fn malformed_is_an_error() {
        let e = try_run("composer.json", "{\"require\": {\"php\": \"^8.1\",,}").unwrap_err();
        assert!(e.message.starts_with("Invalid JSON"), "{}", e.message);
    }

    #[test]
    fn crlf_non_ascii_columns() {
        let t = "{\r\n  \"x\": \"é😀\",\r\n  \"require\": {\"a/b\": \"^1\"}\r\n}";
        let f = run("composer.json", t);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 22, 24)
        );
    }
}
