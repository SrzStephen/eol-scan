//! Detector output against the TS golden outputs (`golden/<repo>.json`, produced by the TS scanner
//! over `fixtures/repos/<repo>`), restricted to the detectors ported so far.

use std::path::{Path, PathBuf};

use eol_core::detectors::{all_detectors, default_registry, DetectContext, SourceFile};
use serde_json::Value;

struct Dir(PathBuf);

impl DetectContext for Dir {
    fn read_file(&self, rel: &str) -> Option<std::rc::Rc<str>> {
        std::fs::read_to_string(self.0.join(rel))
            .ok()
            .map(Into::into)
    }
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            if p.file_name().is_some_and(|n| n == "node_modules") {
                continue;
            }
            walk(root, &p, out);
        } else {
            out.push(
                p.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
        }
    }
}

type Row = (
    String,
    u32,
    String,
    String,
    String,
    String,
    Option<String>,
    [u32; 4],
);

fn row(
    file: &str,
    detector: &str,
    name: &str,
    raw: &str,
    ctx: &str,
    version: Option<&str>,
    r: [u32; 4],
) -> Row {
    (
        file.into(),
        r[0],
        detector.into(),
        name.into(),
        raw.into(),
        ctx.into(),
        version.map(Into::into),
        r,
    )
}

fn check_repo(repo: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/repos")
        .join(repo);
    let all = all_detectors();
    let ids: Vec<&str> = all.iter().map(|d| d.id()).collect();

    let mut paths = Vec::new();
    walk(&root, &root, &mut paths);
    let ctx = Dir(root.clone());
    let mut mine: Vec<Row> = Vec::new();
    for path in paths {
        let text = std::fs::read_to_string(root.join(&path)).unwrap();
        let file = SourceFile {
            path: path.clone(),
            text: text.into(),
        };
        for d in default_registry().matching(&path) {
            for f in d.detect(&file, &ctx).unwrap() {
                let r = f.range;
                // The engine resolves `product`; items always carry `name` as the finding name.
                let name = f.product.clone().unwrap_or(f.name.clone());
                mine.push(row(
                    &f.file,
                    &f.detector,
                    &name,
                    &f.raw_version,
                    &f.context,
                    f.version.as_deref(),
                    [r.start.line, r.start.character, r.end.line, r.end.character],
                ));
            }
        }
    }

    let golden: Value = serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../golden/{repo}.json")),
        )
        .unwrap(),
    )
    .unwrap();
    let mut want: Vec<Row> = golden["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| ids.contains(&i["detector"].as_str().unwrap()))
        .map(|i| {
            let g = |k: &str, f: &str| i["range"][k][f].as_u64().unwrap() as u32;
            row(
                i["file"].as_str().unwrap(),
                i["detector"].as_str().unwrap(),
                i["name"].as_str().unwrap(),
                i["rawVersion"].as_str().unwrap(),
                i["context"].as_str().unwrap(),
                i["version"].as_str(),
                [
                    g("start", "line"),
                    g("start", "character"),
                    g("end", "line"),
                    g("end", "character"),
                ],
            )
        })
        .collect();
    mine.sort();
    want.sort();
    assert_eq!(mine, want, "{repo}");
    assert!(
        !want.is_empty(),
        "{repo} exercises at least one ported detector"
    );
}

#[test]
fn basic_matches_golden() {
    check_repo("basic");
}

#[test]
fn orange_only_matches_golden() {
    check_repo("orange-only");
}

#[test]
fn mixed_matches_golden() {
    check_repo("mixed");
}

#[test]
fn hostile_inputs_never_panic_on_any_detector() {
    let big_line = "a".repeat(200_000);
    let inputs = [
        String::new(),
        "\0\0\0\u{1}\u{7f}".to_string(),
        "\u{FEFF}".to_string(),
        "é😀\r\n\r".to_string(),
        "\r\r\r\n\n".to_string(),
        big_line.clone(),
        format!("FROM {big_line}\n"),
        format!("{{\"image\": \"{big_line}\"}}"),
        "{".repeat(2000),
        "[".repeat(2000),
        "key: &a *a\n- - - -\n? ? ?\n".to_string(),
        "\\\n\\\n\\\n".to_string(),
        "[tools]\n\"\n= =\n".to_string(),
        "jobs:\n  a:\n    steps:\n      - uses: actions/setup-java@v4\n        with: {distribution: [x]}\n".to_string(),
    ];
    let all = all_detectors();
    let ctx = Dir(PathBuf::from("/nonexistent"));
    for d in &all {
        for example in d.examples() {
            for text in &inputs {
                let file = SourceFile {
                    path: example.to_string(),
                    text: text.as_str().into(),
                };
                let _ = d.detect(&file, &ctx);
            }
        }
    }
}
