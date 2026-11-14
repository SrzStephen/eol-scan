//! Port of `detectors/image-ref.ts`: parse container image references.

use super::types::Finding;
use super::util::re;
use crate::types::{Ecosystem, Range, Source};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImageRef {
    pub image: String,
    pub tag: Option<String>,
    pub digest: Option<String>,
    pub version: Option<String>,
    pub os_codename: Option<String>,
    pub os_product: Option<String>,
    pub os_version: Option<String>,
}

/// Parses an image reference. `None` for `scratch` and references with unresolved variables.
pub fn parse_image_ref(reference: &str) -> Option<ImageRef> {
    if reference == "scratch" || reference.contains('$') {
        return None;
    }
    let mut rest = reference;
    let mut digest = None;
    if let Some(at) = rest.find('@') {
        digest = Some(rest[at + 1..].to_string());
        rest = &rest[..at];
    }
    let mut image = rest;
    let mut tag = None;
    // `None < Some(_)`, like the JS `-1` for "not found".
    if let Some(colon) = rest.rfind(':') {
        if Some(colon) > rest.rfind('/') {
            image = &rest[..colon];
            tag = Some(rest[colon + 1..].to_string());
        }
    }
    if image.is_empty() {
        return None;
    }

    let mut out = ImageRef {
        image: image.to_string(),
        tag: tag.clone(),
        digest,
        ..Default::default()
    };
    let tag = match tag {
        Some(t) if !t.is_empty() => t,
        _ => {
            out.version = Some("latest".into());
            return Some(out);
        }
    };
    let segs: Vec<&str> = tag.split('-').collect();
    out.version = Some(if let Some(m) = re!(r"^\d+(\.\d+)*").find(&tag) {
        m.as_str().to_string()
    } else if matches!(tag.as_str(), "lts" | "latest" | "stable") || codename(&tag).is_some() {
        tag.clone()
    } else {
        segs[0].to_string()
    });

    // No base-OS finding when the image is the OS itself (ubuntu:jammy, debian:bookworm-slim).
    let tail = image.rsplit('/').next().unwrap_or(image);
    for s in segs {
        let lower = s.to_lowercase();
        if let Some(os) = codename(&lower).filter(|os| *os != tail) {
            out.os_product = Some(os.to_string());
            out.os_version = Some(lower.clone());
            out.os_codename = Some(lower);
            break;
        }
        if let Some(m) = re!(r"^alpine(\d+\.\d+)$").captures(&lower) {
            out.os_product = Some("alpine-linux".into());
            out.os_version = Some(m[1].to_string());
            out.os_codename = Some(lower);
            break;
        }
    }
    Some(out)
}

fn codename(s: &str) -> Option<&'static str> {
    match s {
        "bookworm" | "bullseye" | "buster" | "trixie" => Some("debian"),
        "jammy" | "noble" | "focal" => Some("ubuntu"),
        _ => None,
    }
}

/// Where an image reference was found.
pub struct At<'a> {
    pub file: &'a str,
    pub range: Range,
}

/// Findings for an image reference: the image itself plus derived OS and JDK findings.
pub fn image_findings(
    reference: &str,
    at: &At<'_>,
    context_prefix: &str,
    detector: &str,
) -> Vec<Finding> {
    let Some(p) = parse_image_ref(reference) else {
        return vec![];
    };
    let context = format!("{context_prefix} {reference}");
    let base = |ecosystem, name: &str, raw: &str| {
        Finding::new(
            detector,
            ecosystem,
            name,
            raw,
            Source::Image,
            at.file,
            at.range,
            context.clone(),
        )
    };
    let mut derived = Vec::new();
    if let (Some(product), Some(version)) = (&p.os_product, &p.os_version) {
        let mut f = base(
            Ecosystem::Runtime,
            product,
            p.os_codename.as_deref().unwrap_or(version),
        );
        f.product = Some(product.clone());
        f.version = Some(version.clone());
        derived.push(f);
    }
    if let Some(m) = p.tag.as_deref().and_then(|t| {
        re!(r"(?:^|-)(eclipse-temurin|temurin|corretto)-(\d+(?:\.\d+)*)(?:-|$)").captures(t)
    }) {
        // The TS pattern ends in the lookahead `(?=-|$)`; here it is consumed and left out of `raw`.
        let product = if &m[1] == "corretto" {
            "amazon-corretto"
        } else {
            "eclipse-temurin"
        };
        let mut f = base(Ecosystem::Runtime, product, &format!("{}-{}", &m[1], &m[2]));
        f.product = Some(product.to_string());
        f.version = Some(m[2].to_string());
        derived.push(f);
    }
    let mut main = base(
        Ecosystem::Docker,
        &p.image,
        p.tag.as_deref().unwrap_or("latest"),
    );
    main.version = p.version.clone();
    main.optional = !derived.is_empty();
    let mut out = vec![main];
    out.extend(derived);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Ecosystem, Position};

    fn at() -> At<'static> {
        At {
            file: "Dockerfile",
            range: Range {
                start: Position {
                    line: 0,
                    character: 0,
                },
                end: Position {
                    line: 0,
                    character: 1,
                },
            },
        }
    }

    #[derive(Default)]
    struct Exp<'a> {
        image: &'a str,
        version: &'a str,
        digest: Option<&'a str>,
        os: Option<(&'a str, &'a str)>,
    }

    #[test]
    fn parse_image_ref_table() {
        let cases = [
            (
                "python:3.8-slim-bookworm",
                Exp {
                    image: "python",
                    version: "3.8",
                    os: Some(("debian", "bookworm")),
                    ..Default::default()
                },
                Some("3.8-slim-bookworm"),
            ),
            (
                "node:18-alpine3.18",
                Exp {
                    image: "node",
                    version: "18",
                    os: Some(("alpine-linux", "3.18")),
                    ..Default::default()
                },
                Some("18-alpine3.18"),
            ),
            (
                "docker.io/library/postgres:13.4",
                Exp {
                    image: "docker.io/library/postgres",
                    version: "13.4",
                    ..Default::default()
                },
                Some("13.4"),
            ),
            (
                "ubuntu:jammy",
                Exp {
                    image: "ubuntu",
                    version: "jammy",
                    ..Default::default()
                },
                Some("jammy"),
            ),
            (
                "node:lts",
                Exp {
                    image: "node",
                    version: "lts",
                    ..Default::default()
                },
                Some("lts"),
            ),
            (
                "node",
                Exp {
                    image: "node",
                    version: "latest",
                    ..Default::default()
                },
                None,
            ),
            (
                "ghcr.io/org/app:1.2@sha256:abc",
                Exp {
                    image: "ghcr.io/org/app",
                    version: "1.2",
                    digest: Some("sha256:abc"),
                    ..Default::default()
                },
                Some("1.2"),
            ),
            (
                "mcr.microsoft.com/dotnet/aspnet:6.0",
                Exp {
                    image: "mcr.microsoft.com/dotnet/aspnet",
                    version: "6.0",
                    ..Default::default()
                },
                Some("6.0"),
            ),
            (
                "localhost:5000/x:2",
                Exp {
                    image: "localhost:5000/x",
                    version: "2",
                    ..Default::default()
                },
                Some("2"),
            ),
            (
                "localhost:5000/x",
                Exp {
                    image: "localhost:5000/x",
                    version: "latest",
                    ..Default::default()
                },
                None,
            ),
            (
                "redis@sha256:ab",
                Exp {
                    image: "redis",
                    version: "latest",
                    digest: Some("sha256:ab"),
                    ..Default::default()
                },
                None,
            ),
            (
                "web:v2-rc1",
                Exp {
                    image: "web",
                    version: "v2",
                    ..Default::default()
                },
                Some("v2-rc1"),
            ),
        ];
        for (r, exp, tag) in cases {
            let p = parse_image_ref(r).unwrap_or_else(|| panic!("{r}"));
            assert_eq!(p.image, exp.image, "{r}");
            assert_eq!(p.version.as_deref(), Some(exp.version), "{r}");
            assert_eq!(p.tag.as_deref(), tag, "{r}");
            assert_eq!(p.digest.as_deref(), exp.digest, "{r}");
            assert_eq!(
                p.os_product.as_deref().zip(p.os_version.as_deref()),
                exp.os,
                "{r}"
            );
        }
    }

    #[test]
    fn scratch_and_unresolved_vars_are_none() {
        assert_eq!(parse_image_ref("scratch"), None);
        assert_eq!(parse_image_ref("node:${V}"), None);
        assert_eq!(parse_image_ref(""), None);
        assert_eq!(parse_image_ref(":3"), None);
    }

    #[test]
    fn empty_tag_keeps_empty_raw_version() {
        let f = image_findings("node:", &at(), "x", "dockerfile");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].raw_version, "");
        assert_eq!(f[0].version.as_deref(), Some("latest"));
    }

    #[test]
    fn os_codename_yields_second_finding() {
        let f = image_findings(
            "python:3.8-slim-bookworm",
            &at(),
            "Dockerfile FROM",
            "dockerfile",
        );
        let got: Vec<_> = f
            .iter()
            .map(|f| {
                (
                    f.ecosystem,
                    f.name.as_str(),
                    f.product.as_deref(),
                    f.version.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                (Ecosystem::Docker, "python", None, Some("3.8")),
                (
                    Ecosystem::Runtime,
                    "debian",
                    Some("debian"),
                    Some("bookworm")
                ),
            ]
        );
        assert!(f[0].optional);
        assert!(!f[1].optional);
        assert_eq!(f[1].raw_version, "bookworm");
        assert_eq!(f[0].context, "Dockerfile FROM python:3.8-slim-bookworm");
        assert_eq!(f[0].raw_version, "3.8-slim-bookworm");
    }

    #[test]
    fn alpine_derived_finding() {
        let f = image_findings("node:18-alpine3.18", &at(), "x", "dockerfile");
        assert_eq!(f[1].product.as_deref(), Some("alpine-linux"));
        assert_eq!(f[1].version.as_deref(), Some("3.18"));
        assert_eq!(f[1].raw_version, "alpine3.18");
    }

    #[test]
    fn jdk_tag_segment_yields_eclipse_temurin_finding() {
        let f = image_findings("maven:3.8-eclipse-temurin-11", &at(), "x", "gitlab-ci");
        let got: Vec<_> = f
            .iter()
            .map(|f| (f.name.as_str(), f.version.as_deref().unwrap(), f.optional))
            .collect();
        assert_eq!(
            got,
            [("maven", "3.8", true), ("eclipse-temurin", "11", false)]
        );
        assert_eq!(f[1].raw_version, "eclipse-temurin-11");
        assert_eq!(f[1].detector, "gitlab-ci");
    }

    #[test]
    fn jdk_variants() {
        let f = image_findings("x:17.0.2-corretto-17.0.2-al2", &at(), "x", "d");
        assert_eq!(f[1].product.as_deref(), Some("amazon-corretto"));
        assert_eq!(f[1].version.as_deref(), Some("17.0.2"));
        assert_eq!(f[1].raw_version, "corretto-17.0.2");
        // Lookahead: the version must end at `-` or the end of the tag.
        assert_eq!(image_findings("x:temurin-17x", &at(), "x", "d").len(), 1);
        // The first candidate fails the lookahead, a later one succeeds.
        let f = image_findings("x:temurin-1x-corretto-8", &at(), "x", "d");
        assert_eq!(f.len(), 2);
        assert_eq!(f[1].product.as_deref(), Some("amazon-corretto"));
    }

    #[test]
    fn codename_tag_on_a_non_os_image_derives_the_base_os_finding() {
        let f = image_findings("node:bookworm-slim", &at(), "x", "dockerfile");
        let got: Vec<_> = f
            .iter()
            .map(|f| (f.name.as_str(), f.product.as_deref(), f.version.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                ("node", None, Some("bookworm")),
                ("debian", Some("debian"), Some("bookworm"))
            ]
        );
    }

    #[test]
    fn os_image_with_its_own_codename_yields_exactly_one_finding() {
        assert_eq!(
            image_findings("ubuntu:jammy", &at(), "x", "dockerfile").len(),
            1
        );
        assert_eq!(
            image_findings("debian:bookworm-slim", &at(), "x", "dockerfile").len(),
            1
        );
        // Registry prefix does not hide the OS image.
        assert_eq!(
            image_findings("docker.io/library/debian:bookworm", &at(), "x", "d").len(),
            1
        );
    }

    #[test]
    fn non_ascii_tags_do_not_panic() {
        let _ = image_findings("é:😀-bookworm", &at(), "x", "d");
        let _ = parse_image_ref("é@é:é");
    }
}
