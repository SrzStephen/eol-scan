mod common;
use common::{fixture_catalog, rel, tiers};
use eol_core::classify::classify;
use eol_core::matcher::match_cycle;
use eol_core::messages::{format_message, latest_supported, unknown_message, MessageInput};
use eol_core::types::*;

const T: &str = "2026-10-19";

fn msg(p: &str, c: &str, source: Source, context: &str) -> String {
    let cat = fixture_catalog();
    let product = cat.get(p).unwrap();
    let release = match_cycle(product, c, &[]).unwrap();
    format_message(&MessageInput {
        product: p,
        cycle: c,
        source,
        context,
        release,
        classification: &classify(release, T, &tiers()),
        latest: latest_supported(product, T),
    })
}

fn fm(r: &Release, source: Source, latest: Option<&Release>) -> String {
    format_message(&MessageInput {
        product: "x",
        cycle: "1",
        source,
        context: "c",
        release: r,
        classification: &classify(r, T, &tiers()),
        latest,
    })
}
fn s(x: &str) -> Option<String> {
    Some(x.to_string())
}

#[test]
fn red() {
    assert_eq!(msg("python", "3.8", Source::Image, "Dockerfile FROM python:3.8-slim"),
        "python 3.8 reached end of life on 2024-10-07 (Dockerfile FROM python:3.8-slim). Latest supported: 3.15 (until 2031-10-31).");
}
#[test]
fn yellow() {
    assert_eq!(msg("postgresql", "14", Source::Image, "docker-compose.yml image postgres:14"),
        "postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker-compose.yml image postgres:14). Latest supported: 18 (until 2030-11-14).");
}
#[test]
fn orange() {
    assert_eq!(msg("nodejs", "22", Source::Versionfile, ".nvmrc 22"),
        "nodejs 22 active support ended on 2025-10-21; security fixes only until 2027-04-30 (.nvmrc 22). Latest supported: 26 (until 2029-04-30).");
}
#[test]
fn range_red() {
    assert_eq!(msg("python", "3.8", Source::Range, "pyproject.toml requires-python >=3.8"),
        "allows python 3.8, which reached end of life on 2024-10-07 (pyproject.toml requires-python >=3.8). Latest supported: 3.15 (until 2031-10-31).");
}
#[test]
fn range_orange() {
    assert_eq!(msg("nodejs", "22", Source::Range, "package.json engines.node >=22"),
        "allows nodejs 22, whose active support ended on 2025-10-21; security fixes only until 2027-04-30 (package.json engines.node >=22). Latest supported: 26 (until 2029-04-30).");
}
#[test]
fn day_wording() {
    let r = Release {
        eol_from: s("2026-10-20"),
        ..rel()
    };
    let m = fm(&r, Source::Image, None);
    assert!(m.contains("(in 1 day)"));
    assert_eq!(m, "x 1 reaches end of life on 2026-10-20 (in 1 day) (c).");
}
#[test]
fn null_dates() {
    let base = Release {
        is_eol: true,
        is_maintained: false,
        ..rel()
    };
    assert_eq!(
        fm(&base, Source::Image, None),
        "x 1 has reached end of life (c)."
    );
    let o1 = Release {
        is_eol: false,
        is_eoas: Some(true),
        eoas_from: Some(None),
        ..base
    };
    assert_eq!(
        fm(&o1, Source::Image, None),
        "x 1 active support has ended; security fixes only (c)."
    );
}
#[test]
fn latest_omitted_or_without_eol_from() {
    let r = Release {
        is_eol: true,
        eol_from: s("2024-01-01"),
        is_maintained: false,
        ..rel()
    };
    assert_eq!(
        fm(&r, Source::Image, None),
        "x 1 reached end of life on 2024-01-01 (c)."
    );
    let l = Release {
        name: "9".into(),
        is_eol: false,
        eol_from: None,
        ..r.clone()
    };
    assert_eq!(
        fm(&r, Source::Image, Some(&l)),
        "x 1 reached end of life on 2024-01-01 (c). Latest supported: 9."
    );
}
#[test]
fn orange_with_null_eol_from_omits_until() {
    let r = Release {
        is_eoas: Some(true),
        eoas_from: Some(s("2025-01-01")),
        ..rel()
    };
    assert_eq!(
        fm(&r, Source::Image, None),
        "x 1 active support ended on 2025-01-01; security fixes only (c)."
    );
}
#[test]
fn unknown() {
    assert_eq!(
        unknown_message("python", "9.9", "Dockerfile FROM python:9.9", true),
        "Could not match python 9.9 to an endoflife.date release (Dockerfile FROM python:9.9)."
    );
    assert_eq!(
        unknown_message("myimage", "1.0", "Dockerfile FROM myimage:1.0", false),
        "myimage is not tracked by endoflife.date (Dockerfile FROM myimage:1.0)."
    );
}
