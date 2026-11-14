use eol_core::ranges::{lower_bound, RangeFlavor::*};

#[test]
fn lower_bound_table() {
    let cases = [
        (">=16", Npm, "16.0.0"),
        ("^18.2", Npm, "18.2.0"),
        (">=14 <21", Npm, "14.0.0"),
        ("18.x || 20.x", Npm, "18.0.0"),
        (">=3.8", Pep440, "3.8"),
        (">=3.8,<4", Pep440, "3.8"),
        ("~=3.9", Pep440, "3.9"),
        ("==3.11.*", Pep440, "3.11"),
        ("^3.10", Pep440, "3.10"),
        ("~> 3.1", Ruby, "3.1"),
        (">= 3.0, < 4", Ruby, "3.0"),
        ("^8.1|^8.2", Composer, "8.1"),
        (">=7.4", Composer, "7.4"),
        ("~8.2.0", Composer, "8.2.0"),
    ];
    for (r, f, v) in cases {
        assert_eq!(lower_bound(r, f).as_deref(), Some(v), "{r} {f:?}");
    }
}

#[test]
fn npm_upper_bound_only_has_no_lower_bound() {
    for r in [
        "<10",
        "<=20",
        "<=0",
        "<=0.0.0",
        "<=0.x",
        "<=0 || <=5",
        "<0",
        "<4",
        "*",
    ] {
        assert_eq!(lower_bound(r, Npm), None, "{r}");
    }
}

#[test]
fn npm_explicit_zero_lower_bounds_are_kept() {
    assert_eq!(lower_bound(">=0.0.0", Npm).as_deref(), Some("0.0.0"));
    assert_eq!(lower_bound("0.x", Npm).as_deref(), Some("0.0.0"));
}

#[test]
fn unparseable_ranges_have_no_lower_bound() {
    assert_eq!(lower_bound("not a range", Npm), None);
    assert_eq!(lower_bound(">=latest", Pep440), None);
}

#[test]
fn upper_bound_only_pep440() {
    assert_eq!(lower_bound("<4", Pep440), None);
}

#[test]
fn npm_extras() {
    assert_eq!(lower_bound("~1.2.3", Npm).as_deref(), Some("1.2.3"));
    assert_eq!(lower_bound("1.2 - 1.4", Npm).as_deref(), Some("1.2.0"));
    assert_eq!(lower_bound(">= 14", Npm).as_deref(), Some("14.0.0"));
    assert_eq!(lower_bound(">1.2.3", Npm).as_deref(), Some("1.2.4"));
    assert_eq!(lower_bound("20 || 18", Npm).as_deref(), Some("18.0.0"));
}
