//! Lockfile detectors against fixtures and golden output.

use std::path::{Path, PathBuf};

use eol_core::detectors::{all_detectors, DetectContext, SourceFile};
use eol_core::types::Range;
use serde_json::Value;

struct Dir(PathBuf);

impl DetectContext for Dir {
    fn read_file(&self, rel: &str) -> Option<std::rc::Rc<str>> {
        std::fs::read_to_string(self.0.join(rel))
            .ok()
            .map(Into::into)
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
        text: std::fs::read_to_string(root.join("package-lock.json"))
            .unwrap()
            .into(),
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

// ---- 20 MB bounded-time guards (against quadratic scans) ----

const TWENTY_MB: usize = 20 * 1024 * 1024;
/// Generous for a debug build; a quadratic scan over 20 MB would take minutes.
const BOUND: std::time::Duration = std::time::Duration::from_secs(60);

struct Mem(std::collections::HashMap<String, String>);

impl DetectContext for Mem {
    fn read_file(&self, rel: &str) -> Option<std::rc::Rc<str>> {
        self.0.get(rel).map(|t| t.as_str().into())
    }
}

/// Grow a document with `entry(i)` until it holds at least 20 MB.
fn fill(head: &str, tail: &str, entry: impl Fn(usize) -> String) -> String {
    let mut s = String::with_capacity(TWENTY_MB + 4096);
    s.push_str(head);
    let mut i = 0;
    while s.len() < TWENTY_MB {
        s.push_str(&entry(i));
        i += 1;
    }
    s.push_str(tail);
    s
}

/// Run the named detector over `text` and assert it finishes in time. Returns the finding count.
fn timed(id: &str, path: &str, text: String, siblings: &[(&str, String)]) -> usize {
    assert!(text.len() >= TWENTY_MB);
    let ctx = Mem(siblings
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect());
    let file = SourceFile {
        path: path.into(),
        text: text.into(),
    };
    let detectors = all_detectors();
    let d = detectors.iter().find(|d| d.id() == id).unwrap();
    let t = std::time::Instant::now();
    let found = d.detect(&file, &ctx).unwrap();
    let el = t.elapsed();
    eprintln!("{id} {path}: {} findings in {el:?}", found.len());
    assert!(el < BOUND, "{id} took {el:?} on 20 MB");
    found.len()
}

fn package_json(n: usize) -> String {
    let deps: Vec<String> = (0..n)
        .map(|i| format!("    \"pkg{i}\": \"^1.0.{i}\""))
        .collect();
    format!(
        "{{\n  \"dependencies\": {{\n{}\n  }}\n}}\n",
        deps.join(",\n")
    )
}

const HASH: &str = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

#[test]
fn package_lock_20mb_is_bounded() {
    let text = fill(
        "{\n  \"lockfileVersion\": 3,\n  \"packages\": {\n",
        "    \"node_modules/zz\": {\"version\": \"1.0.0\"}\n  }\n}\n",
        |i| {
            format!("    \"node_modules/pkg{i}\": {{\n      \"version\": \"1.0.{i}\",\n      \"resolved\": \"https://registry.npmjs.org/pkg{i}/-/pkg{i}-1.0.{i}.tgz\",\n      \"integrity\": \"{HASH}\"\n    }},\n")
        },
    );
    let n = timed(
        "package-lock",
        "package-lock.json",
        text,
        &[("package.json", package_json(2000))],
    );
    assert_eq!(n, 2000);
}

#[test]
fn package_lock_minified_single_line_20mb_is_bounded() {
    let text = fill(
        "{\"lockfileVersion\":3,\"packages\":{",
        "\"node_modules/zz\":{\"version\":\"1.0.0\"}}}",
        |i| {
            format!("\"node_modules/pkg{i}\":{{\"version\":\"1.0.{i}\",\"resolved\":\"https://registry.npmjs.org/pkg{i}/-/pkg{i}-1.0.{i}.tgz\",\"integrity\":\"{HASH}\"}},")
        },
    );
    assert_eq!(text.lines().count(), 1);
    let n = timed(
        "package-lock",
        "package-lock.json",
        text,
        &[("package.json", package_json(2000))],
    );
    assert_eq!(n, 2000);
}

#[test]
fn yarn_lock_20mb_is_bounded() {
    let text = fill("# yarn lockfile v1\n\n", "", |i| {
        format!("pkg{i}@^1.0.{i}:\n  version \"1.0.{i}\"\n  resolved \"https://registry.yarnpkg.com/pkg{i}/-/pkg{i}-1.0.{i}.tgz#0123456789abcdef0123456789abcdef01234567\"\n  integrity {HASH}\n\n")
    });
    let n = timed(
        "yarn-lock",
        "yarn.lock",
        text,
        &[("package.json", package_json(2000))],
    );
    assert!(n > 0);
}

#[test]
fn pnpm_lock_20mb_is_bounded() {
    let head = "lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies:\n".to_string()
        + &(0..2000)
            .map(|i| {
                format!("      pkg{i}:\n        specifier: ^1.0.{i}\n        version: 1.0.{i}\n")
            })
            .collect::<String>()
        + "\npackages:\n\n";
    let text = fill(&head, "", |i| {
        format!("  pkg{i}@1.0.{i}:\n    resolution: {{integrity: {HASH}}}\n    engines: {{node: '>=14'}}\n\n")
    });
    let n = timed(
        "pnpm-lock",
        "pnpm-lock.yaml",
        text,
        &[("package.json", package_json(2000))],
    );
    assert!(n > 0);
}

#[test]
fn uv_lock_20mb_is_bounded() {
    let text = fill("version = 1\nrequires-python = \">=3.9\"\n\n", "", |i| {
        format!("[[package]]\nname = \"pkg{i}\"\nversion = \"1.0.{i}\"\nsource = {{ registry = \"https://pypi.org/simple\" }}\nsdist = {{ url = \"https://files.pythonhosted.org/packages/pkg{i}-1.0.{i}.tar.gz\", hash = \"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\", size = 12345 }}\n\n")
    });
    assert!(timed("uv-lock", "uv.lock", text, &[]) > 0);
}

#[test]
fn poetry_lock_20mb_is_bounded() {
    let text = fill("", "", |i| {
        format!("[[package]]\nname = \"pkg{i}\"\nversion = \"1.0.{i}\"\ndescription = \"Package number {i} with a reasonably long description text.\"\noptional = false\npython-versions = \">=3.8\"\n\n")
    });
    assert!(timed("poetry-lock", "poetry.lock", text, &[]) > 0);
}

#[test]
fn gemfile_lock_20mb_is_bounded() {
    let text = fill(
        "GEM\n  remote: https://rubygems.org/\n  specs:\n",
        "\nPLATFORMS\n  ruby\n",
        |i| format!("    gem{i} (1.0.{i})\n      dep{i} (>= 1.0)\n      other{i} (~> 2.0)\n"),
    );
    assert!(timed("gemfile-lock", "Gemfile.lock", text, &[]) > 0);
}

#[test]
fn requirements_20mb_is_bounded() {
    let text = fill("", "", |i| {
        format!("pkg{i}==1.0.{i}  # pinned dependency number {i}\n")
    });
    assert!(timed("requirements", "requirements.txt", text, &[]) > 0);
}
