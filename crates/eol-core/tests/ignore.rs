use eol_core::config::append::{append_ignore, AddIgnoreArgs};
use eol_core::config::ignore::{match_ignore, IgnoreKey};
use eol_core::config::{parse_config, IgnoreRule};

fn rules() -> Vec<IgnoreRule> {
    parse_config("[[ignore]]\nproduct = \"python\"\ncycle = \"3.9\"\nuntil = 2027-01-31\n[[ignore]]\nfile = \"legacy/**\"\n")
        .unwrap()
        .config
        .ignore
}

fn k<'a>(p: Option<&'a str>, c: Option<&'a str>, f: &'a str) -> IgnoreKey<'a> {
    IgnoreKey {
        product: p,
        cycle: c,
        file: f,
    }
}

#[test]
fn matches_product_cycle_before_expiry() {
    let m = match_ignore(
        &k(Some("python"), Some("3.9"), "Dockerfile"),
        &rules(),
        "2026-10-19",
    )
    .unwrap();
    assert_eq!(m.index, 0);
    assert_eq!(m.line, 0);
}

#[test]
fn expired_until_no_longer_matches() {
    assert!(match_ignore(
        &k(Some("python"), Some("3.9"), "Dockerfile"),
        &rules(),
        "2027-02-01"
    )
    .is_none());
}

#[test]
fn until_inclusive_last_day() {
    assert_eq!(
        match_ignore(
            &k(Some("python"), Some("3.9"), "Dockerfile"),
            &rules(),
            "2027-01-31"
        )
        .unwrap()
        .index,
        0
    );
}

#[test]
fn all_selectors_must_match() {
    assert!(match_ignore(
        &k(Some("python"), Some("3.8"), "Dockerfile"),
        &rules(),
        "2026-10-19"
    )
    .is_none());
    assert!(match_ignore(&k(None, None, "Dockerfile"), &rules(), "2026-10-19").is_none());
}

#[test]
fn normalises_separators_and_globs() {
    let r = rules();
    assert_eq!(
        match_ignore(&k(None, None, "legacy\\svc\\Dockerfile"), &r, "2026-10-19")
            .unwrap()
            .index,
        1
    );
    assert!(match_ignore(&k(None, None, "legacy"), &r, "2026-10-19").is_some());
    assert!(match_ignore(&k(None, None, "other/legacy/x"), &r, "2026-10-19").is_none());
}

#[test]
fn dotfiles_match_like_picomatch_dot_true() {
    let r = parse_config("[[ignore]]\nfile = \"**/*.yml\"\n")
        .unwrap()
        .config
        .ignore;
    assert!(match_ignore(&k(None, None, "a/.ci/x.yml"), &r, "2026-01-01").is_some());
    assert!(match_ignore(&k(None, None, "x.yml"), &r, "2026-01-01").is_some());
}

#[test]
fn match_reports_reason() {
    let r = parse_config("[[ignore]]\nproduct = \"go\"\nreason = \"OPS-1\"\n")
        .unwrap()
        .config
        .ignore;
    let m = match_ignore(&k(Some("go"), None, "f"), &r, "2026-01-01").unwrap();
    assert_eq!(m.reason.as_deref(), Some("OPS-1"));
}

fn args(p: &str) -> AddIgnoreArgs {
    AddIgnoreArgs {
        product: Some(p.into()),
        ..Default::default()
    }
}

#[test]
fn append_creates_with_schema_header() {
    let a = AddIgnoreArgs {
        product: Some("python".into()),
        cycle: Some("3.9".into()),
        until: Some("2027-01-31".into()),
        reason: Some("OPS-1".into()),
        ..Default::default()
    };
    assert_eq!(
        append_ignore("", &a),
        "#:schema https://unpkg.com/eol-scan/schema/eolrc.schema.json\n\n[[ignore]]\nproduct = \"python\"\ncycle = \"3.9\"\nuntil = 2027-01-31\nreason = \"OPS-1\"\n"
    );
}

#[test]
fn append_preserves_existing_text_and_comments() {
    let out = append_ignore("# team config\ncache_ttl_hours = 24", &args("nodejs"));
    assert_eq!(
        out,
        "# team config\ncache_ttl_hours = 24\n\n[[ignore]]\nproduct = \"nodejs\"\n"
    );
    parse_config(&out).unwrap();
}

#[test]
fn append_keeps_trailing_comments_and_collapses_trailing_whitespace() {
    let src = "[[ignore]]\nproduct = \"a\" # why\n\n# trailing note\n\n\n";
    let out = append_ignore(src, &args("b"));
    assert_eq!(
        out,
        "[[ignore]]\nproduct = \"a\" # why\n\n# trailing note\n\n[[ignore]]\nproduct = \"b\"\n"
    );
    let l = parse_config(&out).unwrap();
    assert_eq!(l.config.ignore.len(), 2);
}

#[test]
fn append_escapes_strings() {
    let a = AddIgnoreArgs {
        file: Some("a\"b\\c".into()),
        reason: Some("x\ny".into()),
        ..Default::default()
    };
    let out = append_ignore("", &a);
    let l = parse_config(&out).unwrap();
    assert_eq!(l.config.ignore[0].file.as_deref(), Some("a\"b\\c"));
    assert_eq!(l.config.ignore[0].reason.as_deref(), Some("x\ny"));
}
