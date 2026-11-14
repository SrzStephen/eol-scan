//! Port of `detectors/yaml-images.ts`: `services.*.image` in compose files, `image:` keys and Helm
//! `repository`/`tag` pairs in other YAML.

use std::collections::HashMap;

use super::image_ref::{image_findings, At};
use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::{base_name, js_trim_start, re, unquote};
use crate::types::{Ecosystem, Source};
use crate::yaml::{parse_yaml, PathSeg};

fn dir_of(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i + 1])
}

/// `.env` file: `KEY=value` lines (optionally `export`ed, quoted), comments skipped.
fn env_map(src: Option<&str>) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for line in src.unwrap_or("").split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if js_trim_start(line).starts_with('#') {
            continue;
        }
        if let Some(e) = re!(r"^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$").captures(line) {
            m.insert(e[1].to_string(), unquote(&e[2]).to_string());
        }
    }
    m
}

/// `${VAR}`, `${VAR:-default}`, `${VAR-default}` and `$VAR` from `env`; unknown variables without
/// a default are left as written.
pub(super) fn substitute(reference: &str, env: &HashMap<String, String>) -> String {
    re!(r"\$\{(\w+)(?:(:?-)([^}]*))?\}|\$(\w+)")
        .replace_all(reference, |c: &regex::Captures<'_>| {
            let key = c.get(1).or_else(|| c.get(4)).map_or("", |m| m.as_str());
            let op = c.get(2).map(|m| m.as_str());
            if let Some(v) = env.get(key) {
                if !(op == Some(":-") && v.is_empty()) {
                    return v.clone();
                }
            }
            c.get(3)
                .map_or_else(|| c[0].to_string(), |d| d.as_str().to_string())
        })
        .into_owned()
}

/// `image_findings`, but an image with an unresolved variable in its tag keeps its name with no version.
pub(super) fn ref_findings(
    reference: &str,
    at: &At<'_>,
    prefix: &str,
    detector: &str,
) -> Vec<Finding> {
    let found = image_findings(reference, at, prefix, detector);
    if !found.is_empty() || !reference.contains('$') {
        return found;
    }
    let image = reference.split([':', '@']).next().unwrap_or("");
    if image.is_empty() || image.contains('$') {
        return vec![];
    }
    vec![Finding::new(
        detector,
        Ecosystem::Docker,
        image,
        reference.get(image.len() + 1..).unwrap_or(""),
        Source::Image,
        at.file,
        at.range,
        format!("{prefix} {reference}"),
    )]
}

struct Compose;

impl Detector for Compose {
    fn id(&self) -> &str {
        "compose"
    }
    fn globs(&self) -> &[&str] {
        &["**/*compose*.yml", "**/*compose*.yaml"]
    }
    fn examples(&self) -> &[&str] {
        &[
            "docker-compose.yml",
            "compose.yaml",
            "deploy/docker-compose.prod.yml",
        ]
    }
    fn detect(&self, file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
        let env = env_map(
            ctx.read_file(&format!("{}.env", dir_of(&file.path)))
                .as_deref(),
        );
        let doc = parse_yaml(&file.text)?;
        let prefix = format!("{} image", base_name(&file.path));
        let mut out = Vec::new();
        doc.walk(&mut |path, value| {
            let [PathSeg::Key(a), _, PathSeg::Key(c)] = path else {
                return;
            };
            if a != "services" || c != "image" {
                return;
            }
            let (Some(raw), Some(range)) = (value.text(), value.range()) else {
                return;
            };
            let at = At {
                file: &file.path,
                range,
            };
            out.extend(ref_findings(
                &substitute(raw, &env),
                &at,
                &prefix,
                "compose",
            ));
        });
        Ok(out)
    }
}

struct YamlImages;

impl Detector for YamlImages {
    fn id(&self) -> &str {
        "yaml-images"
    }
    // TS: `**/values*.y?(a)ml` and `**/{k8s,...}/**/*.y?(a)ml`; globset has no `y?(a)ml`.
    fn globs(&self) -> &[&str] {
        &[
            "**/values*.yml",
            "**/values*.yaml",
            "**/{k8s,kubernetes,manifests,deploy,charts,helm}/**/*.yml",
            "**/{k8s,kubernetes,manifests,deploy,charts,helm}/**/*.yaml",
        ]
    }
    fn examples(&self) -> &[&str] {
        &[
            "values.yaml",
            "charts/app/values-prod.yml",
            "k8s/app.yaml",
            "deploy/svc.yml",
        ]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        // Compose files are owned by the compose detector, wherever they live.
        if re!(r"compose.*\.ya?ml$").is_match(base_name(&file.path)) {
            return Ok(vec![]);
        }
        let doc = parse_yaml(&file.text)?;
        let prefix = format!("{} image", base_name(&file.path));
        let mut out = Vec::new();
        doc.walk(&mut |path, value| {
            if value.as_map().is_some() {
                // Helm: repository + tag siblings, anchored on the tag.
                let repo = value.get("repository").and_then(|n| n.text());
                let tag_node = value.get("tag");
                let tag = tag_node.and_then(|n| n.text());
                if let (Some(repo), Some(tag), Some(range)) =
                    (repo, tag, tag_node.and_then(|n| n.range()))
                {
                    if !repo.is_empty() && !tag.is_empty() {
                        let at = At {
                            file: &file.path,
                            range,
                        };
                        out.extend(ref_findings(
                            &format!("{repo}:{tag}"),
                            &at,
                            &prefix,
                            "yaml-images",
                        ));
                    }
                }
                return;
            }
            if !matches!(path.last(), Some(PathSeg::Key(k)) if k == "image") {
                return;
            }
            let (Some(raw), Some(range)) = (value.text(), value.range()) else {
                return;
            };
            if !raw.is_empty() {
                let at = At {
                    file: &file.path,
                    range,
                };
                out.extend(ref_findings(raw, &at, &prefix, "yaml-images"));
            }
        });
        Ok(out)
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(Compose), Box::new(YamlImages)]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::detectors::{all_detectors, matches_path};

    fn summary(f: &[crate::detectors::Finding]) -> Vec<(String, Option<String>, u32)> {
        f.iter()
            .map(|x| (x.name.clone(), x.version.clone(), x.range.start.line))
            .collect()
    }

    #[test]
    fn compose_services_image_with_env_substitution() {
        let ctx = files(&[(".env", "PG_VERSION=14\n")]);
        let f = run_with(
            "docker-compose.yml",
            "services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n  cache:\n    image: \"redis:6.2\"\n  app:\n    build: .\n",
            &ctx,
        );
        let got: Vec<_> = f
            .iter()
            .map(|x| {
                (
                    x.name.as_str(),
                    x.version.as_deref().unwrap(),
                    x.range.start.line,
                    x.context.as_str(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("postgres", "14", 2, "docker-compose.yml image postgres:14"),
                ("redis", "6.2", 4, "docker-compose.yml image redis:6.2"),
            ]
        );
        assert_eq!(f[0].detector, "compose");
    }

    #[test]
    fn compose_default_used_when_env_lacks_var() {
        let text = "services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n";
        for ctx in [files(&[]), files(&[(".env", "OTHER=1\n")])] {
            let f = run_with("docker-compose.yml", text, &ctx);
            assert_eq!(summary(&f), [("postgres".into(), Some("13".into()), 2)]);
        }
    }

    #[test]
    fn compose_env_file_syntax() {
        // `:-` treats an empty value as unset, `-` does not; export, quotes, CRLF and comments.
        let ctx = files(&[(
            ".env",
            "# c\r\nexport A=\"1.1\"\r\nB='2.2'\r\nEMPTY=\r\n  C  =  3.3  \r\n",
        )]);
        let text = "services:\n  a:\n    image: x:${A}\n  b:\n    image: x:${B}\n  c:\n    image: x:${C}\n  d:\n    image: x:${EMPTY:-9}\n  e:\n    image: x:${EMPTY-9}\n  f:\n    image: x:$A\n";
        let got: Vec<_> = run_with("compose.yaml", text, &ctx)
            .into_iter()
            .map(|f| f.version.unwrap_or_default())
            .collect();
        // `x:${EMPTY-9}` keeps the (empty) value: tag is empty -> version latest
        assert_eq!(got, ["1.1", "2.2", "3.3", "9", "latest", "1.1"]);
    }

    #[test]
    fn compose_env_is_read_next_to_the_file() {
        let ctx = files(&[("deploy/.env", "PG_VERSION=14\n")]);
        let f = run_with(
            "deploy/docker-compose.prod.yml",
            "services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n",
            &ctx,
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].detector, "compose");
        assert_eq!(f[0].version.as_deref(), Some("14"));
        assert_eq!(f[0].range.start.line, 2);
    }

    #[test]
    fn compose_unresolved_variable_leaves_version_undefined() {
        let f = run(
            "docker-compose.yml",
            "services:\n  db:\n    image: postgres:${PG_VERSION}\n",
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "postgres");
        assert_eq!(f[0].version, None);
        assert_eq!(f[0].raw_version, "${PG_VERSION}");
        assert_eq!(
            f[0].context,
            "docker-compose.yml image postgres:${PG_VERSION}"
        );
        assert!(run(
            "docker-compose.yml",
            "services:\n  db:\n    image: ${IMG}:1\n"
        )
        .is_empty());
    }

    #[test]
    fn k8s_multi_doc_manifest_containers_and_init_containers() {
        let t = "apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - name: a\n      image: nginx:1.20\n---\nkind: Deployment\nspec:\n  template:\n    spec:\n      initContainers:\n        - image: busybox:1.36\n";
        assert_eq!(
            summary(&run("k8s/app.yaml", t)),
            [
                ("nginx".into(), Some("1.20".into()), 5),
                ("busybox".into(), Some("1.36".into()), 12)
            ]
        );
    }

    #[test]
    fn helm_values_repository_and_tag_anchored_on_tag() {
        let f = run(
            "charts/app/values.yaml",
            "image:\n  repository: bitnami/postgresql\n  tag: \"13.11.0\"\n",
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "bitnami/postgresql");
        assert_eq!(f[0].version.as_deref(), Some("13.11.0"));
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 8, 15)
        );
    }

    #[test]
    fn helm_numeric_tag_keeps_source_spelling() {
        let f = run("values.yaml", "image:\n  repository: python\n  tag: 3.10\n");
        assert_eq!(f[0].version.as_deref(), Some("3.10"));
    }

    #[test]
    fn invalid_yaml_is_an_error_for_the_engine_to_isolate() {
        assert!(try_run("docker-compose.yml", "services: [\n").is_err());
        assert!(try_run("k8s/a.yaml", "a: 1\na: 2\n").is_err());
    }

    #[test]
    fn yaml_images_globs() {
        let all = all_detectors();
        let d = all.iter().find(|d| d.id() == "yaml-images").unwrap();
        for p in [
            "values.yaml",
            "a/values-prod.yml",
            "k8s/x.yaml",
            "charts/app/templates/d.yml",
        ] {
            assert!(matches_path(d.as_ref(), p), "{p}");
        }
        assert!(!matches_path(d.as_ref(), "src/config.yml"));
    }

    #[test]
    fn compose_file_under_a_k8s_style_dir_is_handled_by_compose_only() {
        let ctx = files(&[("deploy/.env", "PG_VERSION=14\n")]);
        let f = run_with(
            "deploy/docker-compose.prod.yml",
            "services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n",
            &ctx,
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].detector, "compose");
    }

    #[test]
    fn non_compose_file_under_deploy_is_still_scanned_by_yaml_images() {
        let f = run("deploy/app.yaml", "spec:\n  image: nginx:1.20\n");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].detector, "yaml-images");
        assert_eq!(f[0].version.as_deref(), Some("1.20"));
    }

    #[test]
    fn ranges_are_utf16_on_crlf_and_non_ascii_files() {
        // The scalar follows non-ASCII text on its own line, and the file has CRLF endings.
        let t = "# é😀 comment\r\nspec:\r\n  name: \"é😀\"\r\n  image: 'nginx:1.20'\r\n";
        let f = run("k8s/app.yaml", t);
        assert_eq!(f.len(), 1);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (3, 10, 3, 20)
        );
        // a non-ASCII value earlier on the same line (flow mapping)
        let f = run(
            "k8s/app.yaml",
            "spec: { name: \"é😀\", image: nginx:1.20 }\n",
        );
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (28, 38));
        // BOM counts as one unit
        let f = run("k8s/app.yaml", "\u{FEFF}image: nginx:1.20\n");
        assert_eq!(f[0].range.start.character, 8);
    }

    #[test]
    fn unresolved_variable_in_yaml_image_keeps_name() {
        let f = run("k8s/a.yaml", "image: nginx:$TAG\n");
        assert_eq!(f[0].name, "nginx");
        assert_eq!(f[0].version, None);
    }

    #[test]
    fn compose_services_as_a_sequence_matches_like_ts() {
        // TS only checks path length 3 and the first/last segments, so an index in between is fine.
        let f = run("compose.yml", "services:\n  - image: nginx:1\n");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "nginx");
    }

    #[test]
    fn aliases_empty_and_odd_documents_do_not_panic() {
        for t in [
            "",
            "---\n---\n",
            "image: *x\n",
            "image:\n",
            "a: &x nginx:1\nimage: *x\n",
            "- image: [a]\n",
            "image: {a: b}\n",
            "image: |\n  nginx:1\n",
            "image: 5\n",
            "image: true\n",
            "\u{0}",
        ] {
            let _ = try_run("k8s/a.yaml", t);
            let _ = try_run("docker-compose.yml", t);
        }
    }
}
