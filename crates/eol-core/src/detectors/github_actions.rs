//! Port of `detectors/github-actions.ts`: runner images and `setup-*` versions of workflows,
//! with `${{ matrix.x }}` expansion.

use std::collections::HashMap;

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::{alias_section, js_trim, re};
use crate::types::{Ecosystem, Range, Source};
use crate::yaml::{parse_yaml, ScalarKind, YamlNode};

const RUNNER_PRODUCT: &str = "github-actions-runner-images";

/// action name -> (product, version input)
fn setup(action: &str) -> Option<(&'static str, &'static str)> {
    Some(match action {
        "actions/setup-node" => ("nodejs", "node-version"),
        "actions/setup-python" => ("python", "python-version"),
        "actions/setup-go" => ("go", "go-version"),
        "actions/setup-dotnet" => ("dotnet", "dotnet-version"),
        "actions/setup-java" => ("eclipse-temurin", "java-version"),
        "ruby/setup-ruby" => ("ruby", "ruby-version"),
        _ => return None,
    })
}

#[derive(Clone)]
struct Val {
    raw: String,
    range: Range,
}

type Matrix = HashMap<String, Vec<Val>>;

/// A scalar's text as written (numbers keep their source spelling, e.g. `3.10`).
fn scalar_text(n: Option<&YamlNode>) -> Option<Val> {
    let s = n?.as_scalar()?;
    let range = s.range?;
    match s.kind {
        ScalarKind::Str | ScalarKind::Int | ScalarKind::Float => Some(Val {
            raw: s.value.clone(),
            range,
        }),
        ScalarKind::Null | ScalarKind::Bool(_) => None,
    }
}

/// JS `String(key.value)` for a scalar key.
fn key_text(k: &YamlNode) -> Option<String> {
    let s = k.as_scalar()?;
    Some(match s.kind {
        ScalarKind::Null => "null".to_string(),
        ScalarKind::Bool(b) => b.to_string(),
        _ => s.value.clone(),
    })
}

/// Candidate values per matrix key: array entries and `include` entries.
fn collect_matrix(matrix: Option<&YamlNode>, into: &mut Matrix) {
    let Some(entries) = matrix.and_then(|m| m.as_map()) else {
        return;
    };
    let mut add = |k: String, v: Option<Val>| {
        if let Some(v) = v {
            into.entry(k).or_default().push(v);
        }
    };
    for (k, v) in entries {
        let Some(key) = key_text(k) else { continue };
        if key == "include" {
            for e in v.as_seq().unwrap_or(&[]) {
                for (ek, ev) in e.as_map().unwrap_or(&[]) {
                    if let Some(ekey) = key_text(ek) {
                        add(ekey, scalar_text(Some(ev)));
                    }
                }
            }
        } else if key != "exclude" {
            for it in v.as_seq().unwrap_or(&[]) {
                add(key.clone(), scalar_text(Some(it)));
            }
        }
    }
}

/// Plain values, or the matrix values a `${{ matrix.key }}` reference expands to.
fn expand(node: Option<&YamlNode>, job_matrix: &Matrix, all: &Matrix) -> Vec<Val> {
    let Some(v) = scalar_text(node) else {
        return vec![];
    };
    if let Some(m) = re!(r"^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$").captures(js_trim(&v.raw)) {
        return job_matrix
            .get(&m[1])
            .or_else(|| all.get(&m[1]))
            .cloned()
            .unwrap_or_default();
    }
    if v.raw.contains("${{") {
        vec![]
    } else {
        vec![v]
    }
}

fn normalise(raw: &str) -> Option<String> {
    let mut v = js_trim(raw);
    if let Some(s) = v.strip_suffix(".x").or_else(|| v.strip_suffix(".X")) {
        v = s;
    }
    v = v.strip_suffix(".*").unwrap_or(v);
    v.starts_with(|c: char| c.is_ascii_digit())
        .then(|| v.to_string())
}

struct GithubActions;

impl Detector for GithubActions {
    fn id(&self) -> &str {
        "github-actions"
    }
    fn globs(&self) -> &[&str] {
        &["**/.github/workflows/*.yml", "**/.github/workflows/*.yaml"]
    }
    fn examples(&self) -> &[&str] {
        &[
            ".github/workflows/ci.yml",
            ".github/workflows/release.yaml",
            "sub/.github/workflows/ci.yml",
        ]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let mut out = Vec::new();
        let mut push = |product: &str, v: &Val, version: String, context: String| {
            let mut f = Finding::new(
                "github-actions",
                Ecosystem::Runtime,
                product,
                v.raw.clone(),
                Source::Ci,
                &file.path,
                v.range,
                context,
            );
            f.product = Some(product.to_string());
            f.version = Some(version);
            out.push(f);
        };
        for root in parse_yaml(&file.text)?.documents {
            let Some(jobs) = root.get("jobs").and_then(|j| j.as_map()) else {
                continue;
            };
            // Matrix references fall back to any matrix in the workflow (reusable/dependent jobs).
            let mut all = Matrix::new();
            for (_, job) in jobs {
                collect_matrix(job.get("strategy").and_then(|s| s.get("matrix")), &mut all);
            }
            for (key, job) in jobs {
                if job.as_map().is_none() {
                    continue;
                }
                let id = key_text(key).unwrap_or_else(|| "?".to_string());
                let mut job_matrix = Matrix::new();
                collect_matrix(
                    job.get("strategy").and_then(|s| s.get("matrix")),
                    &mut job_matrix,
                );
                let runs_on = job.get("runs-on");
                let targets: Vec<&YamlNode> = match runs_on {
                    Some(n) => match n.as_seq() {
                        Some(items) => items.iter().collect(),
                        None => vec![n],
                    },
                    None => vec![],
                };
                for t in targets {
                    for v in expand(Some(t), &job_matrix, &all) {
                        if re!(r"^(ubuntu|windows|macos)-\d").is_match(&v.raw) {
                            push(
                                RUNNER_PRODUCT,
                                &v,
                                v.raw.clone(),
                                format!("job \"{id}\" runs-on {}", v.raw),
                            );
                        }
                    }
                }
                let Some(steps) = job.get("steps").and_then(|s| s.as_seq()) else {
                    continue;
                };
                for s in steps {
                    if s.as_map().is_none() {
                        continue;
                    }
                    let Some(uses) = scalar_text(s.get("uses")) else {
                        continue;
                    };
                    let action = uses.raw.split('@').next().unwrap_or("");
                    let (Some((product, input)), Some(w)) = (
                        setup(action),
                        s.get("with").filter(|w| w.as_map().is_some()),
                    ) else {
                        continue;
                    };
                    let mut product = product.to_string();
                    if uses.raw.starts_with("actions/setup-java") {
                        if let Some(dist) = scalar_text(w.get("distribution")) {
                            match alias_section("javaVendors")
                                .get(&js_trim(&dist.raw).to_lowercase())
                            {
                                Some(mapped) => product = mapped.clone(),
                                None => continue,
                            }
                        }
                    }
                    for v in expand(w.get(input), &job_matrix, &all) {
                        if let Some(version) = normalise(&v.raw) {
                            push(
                                &product,
                                &v,
                                version,
                                format!("job \"{id}\" {action} {}", v.raw),
                            );
                        }
                    }
                }
            }
        }
        Ok(out)
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(GithubActions)]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::types::Source;

    const WF: &str = "jobs:\n  test:\n    runs-on: ubuntu-20.04\n    strategy:\n      matrix:\n        node: [16, 20]\n        os: [ubuntu-22.04, windows-2019]\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${{ matrix.node }}\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.8'\n  build:\n    runs-on: ${{ matrix.os }}\n  other:\n    runs-on: [self-hosted, linux]\n  latest:\n    runs-on: ubuntu-latest";

    fn rows(f: &[crate::detectors::Finding]) -> Vec<(String, String, u32)> {
        f.iter()
            .map(|x| {
                (
                    x.product.clone().unwrap(),
                    x.version.clone().unwrap(),
                    x.range.start.line,
                )
            })
            .collect()
    }

    fn r(a: &str, b: &str, c: u32) -> (String, String, u32) {
        (a.into(), b.into(), c)
    }

    #[test]
    fn runners_matrix_expansion_and_setup_versions() {
        let f = run(".github/workflows/ci.yml", WF);
        assert_eq!(
            rows(&f),
            [
                r("github-actions-runner-images", "ubuntu-20.04", 2),
                r("nodejs", "16", 5),
                r("nodejs", "20", 5),
                r("python", "3.8", 13),
                r("github-actions-runner-images", "ubuntu-22.04", 6),
                r("github-actions-runner-images", "windows-2019", 6),
            ]
        );
        assert!(f
            .iter()
            .all(|x| x.source == Source::Ci && x.detector == "github-actions"));
        assert!(!f.iter().any(|x| x.range.start.line == 10));
        assert_eq!(f[0].context, "job \"test\" runs-on ubuntu-20.04");
        assert_eq!(f[1].context, "job \"test\" actions/setup-node 16");
        assert_eq!(f[1].raw_version, "16");
        assert_eq!(f[3].name, "python");
    }

    #[test]
    fn ubuntu_latest_and_self_hosted_produce_no_findings() {
        let text = "jobs:\n  other:\n    runs-on: [self-hosted, linux]\n  latest:\n    runs-on: ubuntu-latest";
        assert!(run(".github/workflows/ci.yml", text).is_empty());
    }

    #[test]
    fn setup_java_distribution_maps_vendor() {
        let f = run(
            ".github/workflows/j.yml",
            "jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          distribution: corretto\n          java-version: 11\n",
        );
        let j = f
            .iter()
            .find(|x| x.product.as_deref() != Some("github-actions-runner-images"))
            .unwrap();
        assert_eq!(j.product.as_deref(), Some("amazon-corretto"));
        assert_eq!(j.version.as_deref(), Some("11"));
    }

    #[test]
    fn setup_java_defaults_to_temurin_and_unknown_distribution_is_skipped() {
        let f = run(
            ".github/workflows/j.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          java-version: 17\n",
        );
        assert_eq!(rows(&f), [r("eclipse-temurin", "17", 5)]);
        let f = run(
            ".github/workflows/j.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          distribution: nonesuch\n          java-version: 17\n",
        );
        assert!(f.is_empty());
    }

    #[test]
    fn setup_go_and_dotnet() {
        for (action, key, v, product, version) in [
            ("setup-go", "go-version", "'1.21'", "go", "1.21"),
            ("setup-dotnet", "dotnet-version", "'6.0.x'", "dotnet", "6.0"),
            ("setup-python", "python-version", "3.10", "python", "3.10"),
            ("setup-node", "node-version", "\"18.*\"", "nodejs", "18"),
        ] {
            let text = format!(
                "jobs:\n  a:\n    steps:\n      - uses: actions/{action}@v4\n        with:\n          {key}: {v}\n"
            );
            let f = run(".github/workflows/x.yaml", &text);
            assert_eq!(f.len(), 1, "{action}");
            assert_eq!(f[0].product.as_deref(), Some(product));
            assert_eq!(f[0].version.as_deref(), Some(version));
            assert_eq!(f[0].source, Source::Ci);
        }
        let f = run(
            ".github/workflows/x.yaml",
            "jobs:\n  a:\n    steps:\n      - uses: ruby/setup-ruby@v1\n        with:\n          ruby-version: 3.2\n",
        );
        assert_eq!(f[0].product.as_deref(), Some("ruby"));
    }

    #[test]
    fn numeric_version_keeps_its_source_spelling() {
        let f = run(
            ".github/workflows/x.yml",
            "jobs:\n  a:\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: 3.10\n",
        );
        assert_eq!(f[0].raw_version, "3.10");
        assert_eq!(f[0].version.as_deref(), Some("3.10"));
    }

    #[test]
    fn node_version_file_is_skipped() {
        let t = "jobs:\n  a:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version-file: .nvmrc\n";
        assert!(run(".github/workflows/x.yml", t).is_empty());
    }

    #[test]
    fn matrix_include_entries_are_expanded() {
        let t = "jobs:\n  a:\n    strategy:\n      matrix:\n        include:\n          - py: \"3.9\"\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: ${{ matrix.py }}";
        assert_eq!(
            rows(&run(".github/workflows/x.yml", t)),
            [r("python", "3.9", 5)]
        );
    }

    #[test]
    fn matrix_references_fall_back_to_other_jobs_and_unknown_ones_expand_to_nothing() {
        let t = "jobs:\n  a:\n    strategy:\n      matrix:\n        py: ['3.9', 3.12]\n    steps: []\n  b:\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: ${{ matrix.py }}\n      - uses: actions/setup-python@v5\n        with:\n          python-version: ${{ matrix.nope }}\n      - uses: actions/setup-python@v5\n        with:\n          python-version: ${{ env.V }}\n";
        let f = run(".github/workflows/x.yml", t);
        assert_eq!(rows(&f), [r("python", "3.9", 4), r("python", "3.12", 4)]);
    }

    #[test]
    fn invalid_yaml_is_an_error() {
        assert!(try_run(".github/workflows/x.yml", "jobs: [\n").is_err());
    }

    #[test]
    fn crlf_non_ascii_and_bom_columns_are_utf16() {
        let t = "\u{FEFF}# é😀\r\njobs:\r\n  é:\r\n    runs-on: ubuntu-22.04\r\n    steps:\r\n      - name: \"é😀\"\r\n        uses: actions/setup-node@v4\r\n        with: { node-version: \"20\" }\r\n";
        let f = run(".github/workflows/x.yml", t);
        assert_eq!(f.len(), 2);
        let a = f[0].range;
        assert_eq!(
            (a.start.line, a.start.character, a.end.character),
            (3, 13, 25)
        );
        assert_eq!(f[0].context, "job \"é\" runs-on ubuntu-22.04");
        let b = f[1].range;
        assert_eq!(
            (b.start.line, b.start.character, b.end.character),
            (7, 31, 33)
        );
    }

    #[test]
    fn globs() {
        use crate::detectors::{all_detectors, matches_path};
        let all = all_detectors();
        let d = all.iter().find(|d| d.id() == "github-actions").unwrap();
        for p in [".github/workflows/ci.yml", "sub/.github/workflows/r.yaml"] {
            assert!(matches_path(d.as_ref(), p), "{p}");
        }
        assert!(!matches_path(d.as_ref(), ".github/workflows/sub/ci.yml"));
        assert!(!matches_path(d.as_ref(), ".github/dependabot.yml"));
    }

    #[test]
    fn odd_documents_do_not_panic() {
        for t in [
            "",
            "jobs:\n",
            "jobs: 1\n",
            "jobs:\n  a: 1\n",
            "jobs:\n  a:\n    steps: 1\n",
            "jobs:\n  a:\n    runs-on: [[x]]\n",
            "jobs:\n  a:\n    steps:\n      - uses: actions/setup-node\n        with: 3\n",
            "jobs: *x\n",
        ] {
            let _ = try_run(".github/workflows/x.yml", t);
        }
    }
}
