use eol_core::config::*;
use eol_core::types::*;

fn err(text: &str) -> ConfigError {
    let mut e = parse_config(text).unwrap_err();
    assert_eq!(e.len(), 1);
    e.remove(0)
}

#[test]
fn default_values() {
    let d = default_config();
    assert_eq!(d.cache_ttl_hours, 48.0);
    assert_eq!(d.api_base_url, "https://endoflife.date/api/v1");
    assert_eq!(d.unrecognised, Unrecognised::Off);
    assert_eq!(d.tiers.red.severity, Severity::Error);
    assert_eq!(d.tiers.yellow.severity, Severity::Warning);
    assert_eq!(d.tiers.yellow.days, 30);
    assert_eq!(d.tiers.orange.severity, Severity::Information);
    assert!(d.include.is_empty() && d.exclude.is_empty() && d.ignore.is_empty());
    assert_eq!(load_config("").unwrap(), d);
}

#[test]
fn parses_snake_case_and_merges_over_defaults() {
    let c = load_config("cache_ttl_hours = 12\n[tiers.yellow]\ndays = 60\n").unwrap();
    assert_eq!(c.cache_ttl_hours, 12.0);
    assert_eq!(
        c.tiers.yellow,
        YellowSetting {
            enabled: true,
            severity: Severity::Warning,
            days: 60
        }
    );
    let c = load_config("unrecognised = \"hint\"\ninclude = [\"a\"]\nexclude = [\"b\"]\napi_base_url = \"http://x\"\n[tiers.red]\nenabled = false\nseverity = \"hint\"\n").unwrap();
    assert_eq!(c.unrecognised, Unrecognised::Hint);
    assert_eq!(c.include, ["a"]);
    assert_eq!(c.exclude, ["b"]);
    assert_eq!(c.api_base_url, "http://x");
    assert_eq!(
        c.tiers.red,
        TierSetting {
            enabled: false,
            severity: Severity::Hint
        }
    );
}

#[test]
fn toml_dates_become_iso_and_ignore_lines_recorded() {
    let text = "\n[[ignore]]\nproduct = \"python\"\ncycle = \"3.9\"\nuntil = 2027-01-31\nreason = \"OPS-123\"\n\n[[ignore]]\nfile = \"legacy/**\"\n";
    let l = parse_config(text).unwrap();
    let r = &l.config.ignore;
    assert_eq!(r[0].product.as_deref(), Some("python"));
    assert_eq!(r[0].cycle.as_deref(), Some("3.9"));
    assert_eq!(r[0].until.as_deref(), Some("2027-01-31"));
    assert_eq!(r[0].reason.as_deref(), Some("OPS-123"));
    assert_eq!((r[0].index, r[0].line), (0, 1));
    assert_eq!(r[1].file.as_deref(), Some("legacy/**"));
    assert_eq!((r[1].index, r[1].line), (1, 7));
    assert_eq!(
        l.warnings,
        [ConfigWarning {
            line: 7,
            message:
                "Ignore entry has no `until` or `reason`; add them so the suppression is reviewed."
                    .into()
        }]
    );
}

#[test]
fn datetimes_with_offset_keep_local_date() {
    let l = parse_config("[[ignore]]\nproduct=\"x\"\nuntil=2027-01-31T23:00:00-05:00\n").unwrap();
    assert_eq!(l.config.ignore[0].until.as_deref(), Some("2027-01-31"));
    let l = parse_config("[[ignore]]\nproduct=\"x\"\nuntil=2027-02-01T02:00:00+05:00\n").unwrap();
    assert_eq!(l.config.ignore[0].until.as_deref(), Some("2027-02-01"));
    let l = parse_config("[[ignore]]\nproduct=\"x\"\nuntil=2027-01-31T10:00:00Z\n").unwrap();
    assert_eq!(l.config.ignore[0].until.as_deref(), Some("2027-01-31"));
    let l = parse_config("[[ignore]]\nproduct=\"x\"\nuntil=2027-01-31T10:00:00\n").unwrap();
    assert_eq!(l.config.ignore[0].until.as_deref(), Some("2027-01-31"));
}

#[test]
fn warns_when_only_one_of_until_reason() {
    let text = "[[ignore]]\nproduct = \"python\"\nreason = \"pinned by vendor\"\n\n[[ignore]]\nproduct = \"nodejs\"\nuntil = 2027-01-31\n\n[[ignore]]\nproduct = \"go\"\nuntil = 2027-01-31\nreason = \"OPS-1\"\n";
    let w = parse_config(text).unwrap().warnings;
    assert_eq!(w.iter().map(|w| w.line).collect::<Vec<_>>(), [0, 4]);
}

#[test]
fn toml_syntax_error_carries_position() {
    let e = err("cache_ttl_hours = \n");
    assert_eq!((e.line, e.column), (Some(0), Some(18)));
    let e = err("a=1\na=2\n");
    assert_eq!(e.line, Some(1));
}

#[test]
fn toml_syntax_error_after_multibyte_text_does_not_panic() {
    let e = err("# Grüße 😀 ñ\nname = \"ö\"\nbad = é\n");
    assert_eq!((e.line, e.column), (Some(2), Some(6)));
    let e = err("😀😀 = 1\n");
    assert_eq!(e.line, Some(0));
}

#[test]
fn schema_errors_match_ts_messages() {
    let cases: &[(&str, &str)] = &[
        ("foo = 1\n", "foo: must NOT have additional properties"),
        (
            "[tiers]\nfoo=1\n",
            "tiers.foo: must NOT have additional properties",
        ),
        (
            "[tiers.red]\nseverity = \"fatal\"\n",
            "tiers.red.severity: must be equal to one of the allowed values",
        ),
        ("cache_ttl_hours = 0\n", "cache_ttl_hours: must be > 0"),
        (
            "cache_ttl_hours = \"x\"\n",
            "cache_ttl_hours: must be number",
        ),
        (
            "unrecognised=\"x\"\n",
            "unrecognised: must be equal to one of the allowed values",
        ),
        (
            "[tiers.yellow]\ndays = 1.5\n",
            "tiers.yellow.days: must be integer",
        ),
        (
            "[tiers.yellow]\ndays = -1\n",
            "tiers.yellow.days: must be >= 0",
        ),
        (
            "[tiers.yellow]\ndays = \"a\"\n",
            "tiers.yellow.days: must be integer",
        ),
        (
            "[[ignore]]\n",
            "ignore[0]: must have required property 'product'",
        ),
        (
            "[[ignore]]\nreason=\"x\"\n",
            "ignore[0]: must have required property 'product'",
        ),
        (
            "[[ignore]]\nproduct=\"x\"\nuntil=\"2027-13-45\"\n",
            "ignore[0].until: must match format \"date\"",
        ),
        (
            "[[ignore]]\nproduct=\"x\"\nuntil=\"2027-02-29\"\n",
            "ignore[0].until: must match format \"date\"",
        ),
        (
            "[[ignore]]\nproduct=\"x\"\nuntil=10:00:00\n",
            "ignore[0].until: must match format \"date\"",
        ),
        (
            "[[ignore]]\nproduct=1\n",
            "ignore[0].product: must be string",
        ),
        (
            "[[ignore]]\nproduct=\"a\"\nzzz=1\n",
            "ignore[0].zzz: must NOT have additional properties",
        ),
        (
            "[[ignore]]\nfile=\"a\"\ncycle=3\n",
            "ignore[0].cycle: must be string",
        ),
        ("include=[1]\n", "include[0]: must be string"),
        ("include=\"a\"\n", "include: must be array"),
        ("tiers=1\n", "tiers: must be object"),
        ("ignore=1\n", "ignore: must be array"),
        (
            "cache_ttl_hours = 2027-01-01\n",
            "cache_ttl_hours: must be number",
        ),
    ];
    for (text, msg) in cases {
        let e = err(text);
        assert_eq!(&e.message, msg, "for {text:?}");
        assert_eq!(e.line, None, "for {text:?}");
    }
}

#[test]
fn float_valued_integer_is_accepted() {
    assert_eq!(
        load_config("[tiers.yellow]\ndays = 3.0\n")
            .unwrap()
            .tiers
            .yellow
            .days,
        3
    );
}

#[test]
fn embedded_schema_matches_repo_schema() {
    let repo = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../schema/eolrc.schema.json"
    ))
    .unwrap();
    assert_eq!(repo, SCHEMA_JSON);
}
