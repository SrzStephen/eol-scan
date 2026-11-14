//! Port of `detectors/php-lockfile.ts`: `composer.lock` packages.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::json_deps::parse_checked;
use super::util::line_index::LineIndex;
use super::util::FnDetector;
use crate::types::{Ecosystem, Source};

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let root = parse_checked(&file.text)?;
    let Some(pkgs) = root.get("packages").and_then(|p| p.as_array()) else {
        return Ok(vec![]);
    };
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for p in pkgs {
        let (Some(name), Some(v)) = (p.get("name"), p.get("version")) else {
            continue;
        };
        let (Some(name), Some(raw)) = (name.as_str(), v.as_str()) else {
            continue;
        };
        // TS `raw.replace(/^v/i, '')`
        let version = raw
            .strip_prefix('v')
            .or_else(|| raw.strip_prefix('V'))
            .unwrap_or(raw);
        if !version.as_bytes().first().is_some_and(u8::is_ascii_digit) {
            continue; // dev-main and other branch aliases
        }
        let start = v.start + 1 + (raw.len() - version.len());
        let mut f = Finding::new(
            "composer-lock",
            Ecosystem::Composer,
            name,
            raw,
            Source::Lock,
            &file.path,
            ix.range(start, v.end - 1),
            format!("composer.lock {name} {raw}"),
        );
        f.version = Some(version.to_string());
        f.optional = true;
        out.push(f);
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "composer-lock",
        globs: &["**/composer.lock"],
        examples: &["composer.lock"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn packages() {
        let t = "{\n  \"packages\": [\n    { \"name\": \"laravel/framework\", \"version\": \"v10.48.2\" }\n  ]\n}\n";
        let f = run("composer.lock", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "laravel/framework");
        assert_eq!(f[0].version.as_deref(), Some("10.48.2"));
        assert_eq!(f[0].raw_version, "v10.48.2");
        assert_eq!(f[0].context, "composer.lock laravel/framework v10.48.2");
        assert_eq!(f[0].source, crate::types::Source::Lock);
        assert!(f[0].optional);
        let r = f[0].range;
        // the `v` prefix is excluded from the range
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 48, 55)
        );
    }

    #[test]
    fn branch_aliases_and_bad_shapes_are_skipped() {
        let t = r#"{"packages":[{"name":"a/b","version":"dev-main"},{"name":"c/d","version":"V2.0.0"},{"name":"e/f"},{"version":"1.0"},{"name":1,"version":"1.0"},{"name":"g/h","version":3},"x"],"packages-dev":[{"name":"i/j","version":"1.0"}]}"#;
        let f = run("composer.lock", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "c/d");
        assert_eq!(f[0].version.as_deref(), Some("2.0.0"));
        assert!(run("composer.lock", "{\"packages\":{}}").is_empty());
        assert!(run("composer.lock", "[]").is_empty());
    }

    #[test]
    fn errors() {
        let e = try_run("composer.lock", "{\"packages\": [").unwrap_err();
        assert!(e.message.starts_with("Invalid JSON"), "{}", e.message);
        assert!(try_run("composer.lock", "").is_err());
    }

    #[test]
    fn crlf_non_ascii() {
        let t = "{\r\n  \"x\": \"é😀\", \"packages\": [{\"name\": \"é/😀\", \"version\": \"1.0.0\"}]\r\n}";
        let f = run("composer.lock", t);
        let r = f[0].range;
        // `  "x": "é😀", "packages": [{"name": "é/😀", "version": "` is 56 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 56, 61)
        );
    }
}
