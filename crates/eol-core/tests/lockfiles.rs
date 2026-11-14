//! Lockfile detectors against fixtures and golden output.

use std::path::{Path, PathBuf};

use eol_core::detectors::{all_detectors, DetectContext, SourceFile};
use eol_core::types::Range;
use serde_json::Value;

struct Dir(PathBuf);

impl DetectContext for Dir {
    fn read_file(&self, rel: &str) -> Option<String> {
        std::fs::read_to_string(self.0.join(rel)).ok()
    }
}

fn quad(r: Range) -> [u32; 4] {
    [r.start.line, r.start.character, r.end.line, r.end.character]
}

fn json_quad(v: &Value) -> [u32; 4] {
    let g = |k: &str, f: &str| v[k][f].as_u64().unwrap() as u32;
    [
        g("start", "line"),
        g("start", "character"),
        g("end", "line"),
        g("end", "character"),
    ]
}

/// The `js-lock` fixture: the lock finding (range and manifest anchor) equals the TS golden item.
/// The engine later drops the `package.json` range finding in favour of the lock one, so only the
/// lockfile detector is compared here.
#[test]
fn js_lock_lock_finding_matches_golden_with_anchor() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/repos/js-lock");
    let ctx = Dir(root.clone());
    let file = SourceFile {
        path: "package-lock.json".into(),
        text: std::fs::read_to_string(root.join("package-lock.json")).unwrap(),
    };
    let detectors = all_detectors();
    let d = detectors.iter().find(|d| d.id() == "package-lock").unwrap();
    let found = d.detect(&file, &ctx).unwrap();
    assert_eq!(found.len(), 1);

    let golden: Value = serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden/js-lock.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let item = golden["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["detector"] == "package-lock")
        .unwrap();
    let f = &found[0];
    assert_eq!(f.name, item["name"].as_str().unwrap());
    assert_eq!(f.version.as_deref(), item["version"].as_str());
    assert_eq!(f.context, item["context"].as_str().unwrap());
    assert_eq!(quad(f.range), json_quad(&item["range"]));
    let a = f.anchor.as_ref().unwrap();
    assert_eq!(a.file, item["anchorFile"].as_str().unwrap());
    assert_eq!(quad(a.range), json_quad(&item["anchorRange"]));
}
