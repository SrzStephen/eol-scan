//! Port of `detectors/nuget-lockfile.ts`: direct dependencies of a `packages.lock.json`.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::json_deps::parse_checked;
use super::util::line_index::LineIndex;
use super::util::FnDetector;
use crate::types::{Ecosystem, Source};

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let root = parse_checked(&file.text)?;
    let Some(tfms) = root.get("dependencies").and_then(|d| d.as_object()) else {
        return Ok(vec![]);
    };
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    for (tfm_name, pkgs) in tfms {
        let Some(pkgs) = pkgs.as_object() else {
            continue;
        };
        for (name, body) in pkgs {
            if body.get("type").and_then(|t| t.as_str()) != Some("Direct") {
                continue;
            }
            let Some(v) = body.get("resolved") else {
                continue;
            };
            let Some(version) = v
                .as_str()
                .filter(|s| s.as_bytes().first().is_some_and(u8::is_ascii_digit))
            else {
                continue;
            };
            let mut f = Finding::new(
                "nuget-lock",
                Ecosystem::Nuget,
                name.as_str(),
                version,
                Source::Lock,
                &file.path,
                ix.range(v.start + 1, v.end - 1),
                format!("packages.lock.json {tfm_name} {name} {version}"),
            );
            f.version = Some(version.to_string());
            f.optional = true;
            out.push(f);
        }
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "nuget-lock",
        globs: &["**/packages.lock.json"],
        examples: &["packages.lock.json"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::types::{Ecosystem, Source};

    #[test]
    fn direct_dependencies_only() {
        let t = r#"{
  "version": 1,
  "dependencies": {
    "net6.0": {
      "Newtonsoft.Json": { "type": "Direct", "requested": "[13.0.1, )", "resolved": "13.0.1" },
      "System.Memory": { "type": "Transitive", "resolved": "4.5.5" }
    }
  }
}"#;
        let f = run("packages.lock.json", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].ecosystem, Ecosystem::Nuget);
        assert_eq!(f[0].name, "Newtonsoft.Json");
        assert_eq!(f[0].version.as_deref(), Some("13.0.1"));
        assert_eq!(f[0].source, Source::Lock);
        assert!(f[0].optional);
        assert_eq!(
            f[0].context,
            "packages.lock.json net6.0 Newtonsoft.Json 13.0.1"
        );
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (4, 85, 91)
        );
    }

    #[test]
    fn several_frameworks_and_bad_shapes() {
        let t = r#"{"dependencies":{"net6.0":{"A":{"type":"Direct","resolved":"1.0.0"}},"net8.0":{"A":{"type":"Direct","resolved":"2.0.0"},"B":{"type":"Direct","resolved":"x"},"C":{"type":"Direct"},"D":5,"E":{"type":"direct","resolved":"3.0.0"}},"bad":[1]}}"#;
        let f = run("packages.lock.json", t);
        assert_eq!(
            f.iter()
                .map(|f| (f.context.as_str(), f.version.as_deref().unwrap()))
                .collect::<Vec<_>>(),
            [
                ("packages.lock.json net6.0 A 1.0.0", "1.0.0"),
                ("packages.lock.json net8.0 A 2.0.0", "2.0.0")
            ]
        );
        assert!(run("packages.lock.json", "{\"dependencies\":[]}").is_empty());
        assert!(run("packages.lock.json", "5").is_empty());
    }

    #[test]
    fn errors() {
        let e = try_run("packages.lock.json", "{\"dependencies\": {").unwrap_err();
        assert!(e.message.starts_with("Invalid JSON"), "{}", e.message);
    }

    #[test]
    fn crlf_non_ascii() {
        let t = "{\r\n  \"é😀\": 1, \"dependencies\": {\"net6.0\": {\"é\": {\"type\": \"Direct\", \"resolved\": \"1.0.0\"}}}\r\n}";
        let f = run("packages.lock.json", t);
        let r = f[0].range;
        // `  "é😀": 1, "dependencies": {"net6.0": {"é": {"type": "Direct", "resolved": "` is 77 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 77, 82)
        );
    }
}
