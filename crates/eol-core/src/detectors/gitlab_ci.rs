//! Port of `detectors/gitlab-ci.ts`: `image`/`services` of `.gitlab-ci.yml` and its local includes.

use std::collections::{HashMap, HashSet};

use super::image_ref::{image_findings, At};
use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::base_name;
use super::yaml_images::substitute;
use crate::yaml::{parse_yaml, YamlError, YamlNode};

type Env = HashMap<String, String>;

/// `variables:` entries on top of `into`. `VAR: { value: "x" }` is the long form.
fn vars(node: Option<&YamlNode>, into: &Env) -> Env {
    let mut m = into.clone();
    if let Some(entries) = node.and_then(|n| n.as_map()) {
        for (k, v) in entries {
            let v = if v.as_map().is_some() {
                v.get("value").and_then(|n| n.text())
            } else {
                v.text()
            };
            if let (Some(k), Some(v)) = (k.text(), v) {
                m.insert(k.to_string(), v.to_string());
            }
        }
    }
    m
}

/// An image or service entry: a string, or a mapping with `name`.
fn image_ref(node: &YamlNode, env: &Env, file: &str, prefix: &str) -> Vec<Finding> {
    let scalar = if node.as_map().is_some() {
        match node.get("name") {
            Some(n) => n,
            None => return vec![],
        }
    } else {
        node
    };
    let (Some(raw), Some(range)) = (scalar.text(), scalar.range()) else {
        return vec![];
    };
    image_findings(
        &substitute(raw, env),
        &At { file, range },
        prefix,
        "gitlab-ci",
    )
}

fn includes(node: &YamlNode) -> Vec<String> {
    let items: Vec<&YamlNode> = match node.as_seq() {
        Some(s) => s.iter().collect(),
        None => vec![node],
    };
    items
        .into_iter()
        .filter_map(|it| {
            let p = if it.as_map().is_some() {
                it.get("local").and_then(|n| n.text())
            } else {
                it.text()
            };
            p.filter(|p| !p.is_empty())
                .map(|p| p.trim_start_matches('/').to_string())
        })
        .collect()
}

fn section(out: &mut Vec<Finding>, path: &str, owner: &YamlNode, label: &str, env: &Env) {
    if let Some(image) = owner.get("image") {
        out.extend(image_ref(image, env, path, &format!("{label} image")));
    }
    if let Some(services) = owner.get("services").and_then(|s| s.as_seq()) {
        for s in services {
            out.extend(image_ref(s, env, path, &format!("{label} service")));
        }
    }
}

fn scan_file(
    path: &str,
    src: &str,
    ctx: &dyn DetectContext,
    visited: &mut HashSet<String>,
) -> Result<Vec<Finding>, YamlError> {
    visited.insert(path.to_string());
    let mut out = Vec::new();
    let b = base_name(path);
    let mut incs: Vec<String> = Vec::new();
    for root in parse_yaml(src)?.documents {
        let Some(entries) = root.as_map() else {
            continue;
        };
        let top = vars(root.get("variables"), &Env::new());
        for (k, v) in entries {
            let Some(key) = k.text() else { continue };
            if key == "include" {
                incs.extend(includes(v));
                continue;
            }
            if key == "variables" || (v.as_map().is_none() && key != "image") {
                continue;
            }
            if key == "image" {
                out.extend(image_ref(v, &top, path, &format!("{b} image")));
                continue;
            }
            if key == "default" {
                section(&mut out, path, v, &format!("{b} default"), &top);
            } else {
                let env = vars(v.get("variables"), &top);
                section(&mut out, path, v, &format!("{b} job \"{key}\""), &env);
            }
        }
    }
    for inc in incs {
        if visited.contains(&inc) {
            continue;
        }
        let Some(t) = ctx.read_file(&inc) else {
            continue;
        };
        // An unparseable include is skipped.
        if let Ok(found) = scan_file(&inc, &t, ctx, visited) {
            out.extend(found);
        }
    }
    Ok(out)
}

struct GitlabCi;

impl Detector for GitlabCi {
    fn id(&self) -> &str {
        "gitlab-ci"
    }
    fn globs(&self) -> &[&str] {
        &[
            "**/.gitlab-ci.yml",
            "**/.gitlab-ci.yaml",
            "**/.gitlab/ci/**/*.yml",
            "**/.gitlab/ci/**/*.yaml",
        ]
    }
    fn examples(&self) -> &[&str] {
        &[
            ".gitlab-ci.yml",
            ".gitlab-ci.yaml",
            ".gitlab/ci/build.yml",
            "sub/.gitlab-ci.yml",
        ]
    }
    fn detect(&self, file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
        Ok(scan_file(&file.path, &file.text, ctx, &mut HashSet::new())?)
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(GitlabCi)]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    const YML: &str = "image: ubuntu:20.04\ndefault:\n  image: { name: \"python:3.8\" }\nvariables:\n  PG: \"13\"\ntest:\n  image:\n    name: node:16\n    entrypoint: [\"\"]\n  services:\n    - postgres:$PG\n    - name: redis:6\n      alias: cache\n.template:\n  image: golang:1.21\ninclude:\n  - local: ci/build.yml\n  - project: other/repo\n    file: x.yml";

    fn rows(f: &[crate::detectors::Finding]) -> Vec<(String, String, String, u32)> {
        f.iter()
            .map(|x| {
                (
                    x.file.clone(),
                    x.name.clone(),
                    x.version.clone().unwrap_or_default(),
                    x.range.start.line,
                )
            })
            .collect()
    }

    fn r(a: &str, b: &str, c: &str, d: u32) -> (String, String, String, u32) {
        (a.into(), b.into(), c.into(), d)
    }

    #[test]
    fn finds_every_image_form() {
        let ctx = files(&[(
            "ci/build.yml",
            "build:\n  image: maven:3.8-eclipse-temurin-11\n",
        )]);
        let f = run_with(".gitlab-ci.yml", YML, &ctx);
        assert_eq!(
            rows(&f),
            [
                r(".gitlab-ci.yml", "ubuntu", "20.04", 0),
                r(".gitlab-ci.yml", "python", "3.8", 2),
                r(".gitlab-ci.yml", "node", "16", 7),
                r(".gitlab-ci.yml", "postgres", "13", 10),
                r(".gitlab-ci.yml", "redis", "6", 11),
                r(".gitlab-ci.yml", "golang", "1.21", 14),
                r("ci/build.yml", "maven", "3.8", 1),
                r("ci/build.yml", "eclipse-temurin", "11", 1),
            ]
        );
        assert!(f.iter().all(|x| x.detector == "gitlab-ci"));
    }

    #[test]
    fn contexts_name_the_job_default_or_file() {
        let f = run(".gitlab-ci.yml", "test:\n  image: node:16\n");
        assert_eq!(f[0].context, ".gitlab-ci.yml job \"test\" image node:16");
        let f = run(
            ".gitlab-ci.yml",
            "image: a:1\ndefault:\n  image: b:2\n  services: [c:3]\n",
        );
        let c: Vec<_> = f.iter().map(|x| x.context.as_str()).collect();
        assert_eq!(
            c,
            [
                ".gitlab-ci.yml image a:1",
                ".gitlab-ci.yml default image b:2",
                ".gitlab-ci.yml default service c:3",
            ]
        );
    }

    #[test]
    fn string_form_include_and_missing_local_include_are_tolerated() {
        let ctx = files(&[("ci/build.yml", "build:\n  image: node:18\n")]);
        let f = run_with(
            ".gitlab-ci.yml",
            "image: alpine:3.18\ninclude: ci/build.yml\n",
            &ctx,
        );
        assert_eq!(
            rows(&f),
            [
                r(".gitlab-ci.yml", "alpine", "3.18", 0),
                r("ci/build.yml", "node", "18", 1)
            ]
        );
        let f = run(
            ".gitlab-ci.yml",
            "image: alpine:3.18\ninclude:\n  - local: ci/missing.yml\n",
        );
        assert_eq!(rows(&f), [r(".gitlab-ci.yml", "alpine", "3.18", 0)]);
        // leading slashes are stripped
        let f = run_with(".gitlab-ci.yml", "include: /ci/build.yml\n", &ctx);
        assert_eq!(rows(&f), [r("ci/build.yml", "node", "18", 1)]);
    }

    #[test]
    fn include_cycles_do_not_loop() {
        let ctx = files(&[
            (
                "ci/a.yml",
                "a:\n  image: node:18\ninclude:\n  - local: .gitlab-ci.yml\n",
            ),
            (
                ".gitlab-ci.yml",
                "image: alpine:3.18\ninclude:\n  - local: ci/a.yml\n",
            ),
        ]);
        let f = run_with(
            ".gitlab-ci.yml",
            "image: alpine:3.18\ninclude:\n  - local: ci/a.yml\n",
            &ctx,
        );
        let got: Vec<_> = f
            .iter()
            .map(|x| (x.file.as_str(), x.name.as_str()))
            .collect();
        assert_eq!(got, [(".gitlab-ci.yml", "alpine"), ("ci/a.yml", "node")]);
    }

    #[test]
    fn variable_defined_only_at_job_level_is_used_for_that_job() {
        let f = run(
            ".gitlab-ci.yml",
            "test:\n  variables:\n    V: \"14\"\n  image: postgres:$V\nother:\n  image: postgres:$V\n",
        );
        let got: Vec<_> = f
            .iter()
            .map(|x| (x.name.as_str(), x.version.as_deref(), x.range.start.line))
            .collect();
        assert_eq!(got, [("postgres", Some("14"), 3)]);
    }

    #[test]
    fn long_form_variable_value() {
        let f = run(
            ".gitlab-ci.yml",
            "variables:\n  V:\n    value: \"15\"\n    description: d\ntest:\n  image: postgres:$V\n",
        );
        assert_eq!(f[0].version.as_deref(), Some("15"));
    }

    #[test]
    fn invalid_main_file_is_an_error_but_an_invalid_include_is_skipped() {
        assert!(try_run(".gitlab-ci.yml", "image: [\n").is_err());
        let ctx = files(&[("ci/bad.yml", "x: [\n")]);
        let f = try_run_with(
            ".gitlab-ci.yml",
            "image: alpine:3.18\ninclude: ci/bad.yml\n",
            &ctx,
        )
        .unwrap();
        assert_eq!(f.len(), 1);
    }

    #[test]
    fn crlf_and_non_ascii_columns_are_utf16() {
        let t = "# é😀\r\nvariables: { NAME: \"é😀\" }\r\ntest:\r\n  image: \"node:16\"\r\n";
        let f = run(".gitlab-ci.yml", t);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (3, 10, 3, 17)
        );
    }

    #[test]
    fn globs() {
        use crate::detectors::{all_detectors, matches_path};
        let all = all_detectors();
        let d = all.iter().find(|d| d.id() == "gitlab-ci").unwrap();
        for p in [
            ".gitlab-ci.yml",
            "sub/.gitlab-ci.yaml",
            ".gitlab/ci/build.yml",
            ".gitlab/ci/a/b.yaml",
        ] {
            assert!(matches_path(d.as_ref(), p), "{p}");
        }
        assert!(!matches_path(d.as_ref(), "ci/build.yml"));
    }

    #[test]
    fn odd_documents_do_not_panic() {
        for t in [
            "",
            "- a\n",
            "image:\nservices:\n",
            "a: *x\n",
            "image: [a]\n",
            "include: [[a]]\n",
            "include:\n",
        ] {
            let _ = try_run(".gitlab-ci.yml", t);
        }
    }
}
