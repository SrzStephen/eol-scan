//! Port of `detectors/devcontainer.ts`: the root `image` of a devcontainer.json (JSONC).

use super::image_ref::{image_findings, At};
use super::jsonc::{parse_jsonc, Kind};
use super::types::{DetectContext, DetectError, DetectResult, Detector, SourceFile};
use super::util::{base_name, line_col};
use crate::position::range_at;

struct Devcontainer;

impl Detector for Devcontainer {
    fn id(&self) -> &str {
        "devcontainer"
    }
    fn globs(&self) -> &[&str] {
        &[
            "**/.devcontainer/devcontainer.json",
            "**/.devcontainer.json",
            "**/.devcontainer/*/devcontainer.json",
        ]
    }
    fn examples(&self) -> &[&str] {
        &[
            ".devcontainer/devcontainer.json",
            ".devcontainer.json",
            "app/.devcontainer/python/devcontainer.json",
        ]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let tree = parse_jsonc(&file.text).map_err(|e| DetectError {
            message: format!("Invalid devcontainer JSON: {}", e.code),
        })?;
        let Kind::Object(props) = &tree.kind else {
            return Ok(vec![]);
        };
        // jsonc `findNodeAtLocation`: the first property named `image`.
        let Some((_, node)) = props.iter().find(|(k, _)| k == "image") else {
            return Ok(vec![]);
        };
        let Kind::Str(value) = &node.kind else {
            return Ok(vec![]);
        };
        let (line, col) = line_col(&file.text, node.start + 1);
        let range = range_at(&file.text, line, col, node.end - node.start - 2);
        let prefix = format!("{} image", base_name(&file.path));
        let at = At {
            file: &file.path,
            range,
        };
        Ok(image_findings(value, &at, &prefix, "devcontainer"))
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(Devcontainer)]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn devcontainer_image_jsonc_with_comments() {
        let f = run(
            ".devcontainer/devcontainer.json",
            "{\n  // base\n  \"image\": \"mcr.microsoft.com/devcontainers/python:3.8\",\n}\n",
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].version.as_deref(), Some("3.8"));
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 12, 54)
        );
        assert_eq!(
            f[0].context,
            "devcontainer.json image mcr.microsoft.com/devcontainers/python:3.8"
        );
    }

    #[test]
    fn devcontainer_globs() {
        for p in [
            ".devcontainer/devcontainer.json",
            ".devcontainer.json",
            "x/.devcontainer/py/devcontainer.json",
        ] {
            let v: Vec<_> = run(p, "{\"image\":\"python:3.9\"}")
                .into_iter()
                .map(|f| f.version)
                .collect();
            assert_eq!(v, [Some("3.9".to_string())], "{p}");
        }
    }

    #[test]
    fn base_image_with_ubuntu_codename_yields_a_base_os_finding() {
        let f = run(
            ".devcontainer.json",
            "{\"image\": \"mcr.microsoft.com/devcontainers/base:jammy\"}",
        );
        assert!(f
            .iter()
            .any(|x| x.name == "ubuntu" && x.version.as_deref() == Some("jammy")));
    }

    #[test]
    fn no_image_key_yields_nothing() {
        assert!(run(
            ".devcontainer.json",
            "{\"build\": {\"dockerfile\": \"Dockerfile\"}}"
        )
        .is_empty());
        assert!(run(".devcontainer.json", "[1]").is_empty());
        assert!(run(".devcontainer.json", "{\"image\": 5}").is_empty());
        assert!(run(".devcontainer.json", "{\"a\": {\"image\": \"x:1\"}}").is_empty());
    }

    #[test]
    fn first_image_property_wins() {
        let f = run(".devcontainer.json", "{\"image\": 1, \"image\": \"x:1\"}");
        assert!(f.is_empty());
        let f = run(
            ".devcontainer.json",
            "{\"image\": \"x:1\", \"image\": \"y:2\"}",
        );
        assert_eq!(f[0].name, "x");
    }

    #[test]
    fn invalid_json_is_an_error() {
        let e = try_run(".devcontainer.json", "{\"image\": ").unwrap_err();
        assert!(
            e.message.starts_with("Invalid devcontainer JSON: "),
            "{}",
            e.message
        );
        assert!(try_run(".devcontainer.json", "").is_err());
        assert!(try_run(".devcontainer.json", "{image: 'x'}").is_err());
    }

    #[test]
    fn crlf_and_non_ascii_columns_are_utf16() {
        let t = "{\r\n  // é😀 base\r\n  \"name\": \"é😀\", \"image\": \"python:3.8\"\r\n}\r\n";
        let f = run(".devcontainer.json", t);
        let r = f[0].range;
        // `  "name": "é😀", "image": "` is 27 UTF-16 units; the reference is 10 wide.
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (2, 27, 2, 37)
        );
    }
}
