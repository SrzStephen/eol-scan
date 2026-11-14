mod common;
use common::{rel, tiers};
use eol_core::classify::classify;
use eol_core::types::*;

const T: &str = "2026-10-19";

fn c(tier: Tier, kind: Option<ClassKind>, date: Option<&str>, days: Option<i64>) -> Classification {
    Classification {
        tier,
        kind,
        date: date.map(String::from),
        days_until: days,
    }
}
fn s(x: &str) -> Option<String> {
    Some(x.to_string())
}

#[test]
fn table() {
    use ClassKind::*;
    use Tier::*;
    let cases: Vec<(&str, Release, Classification)> = vec![
        (
            "isEol true",
            Release {
                is_eol: true,
                eol_from: s("2024-10-07"),
                ..rel()
            },
            c(Red, Some(Eol), Some("2024-10-07"), None),
        ),
        (
            "eol date reached today",
            Release {
                eol_from: s("2026-10-19"),
                ..rel()
            },
            c(Red, Some(Eol), Some("2026-10-19"), None),
        ),
        (
            "isEol true with null date",
            Release {
                is_eol: true,
                ..rel()
            },
            c(Red, Some(Eol), None, None),
        ),
        (
            "eol + eoas both past",
            Release {
                is_eol: true,
                eol_from: s("2024-10-07"),
                is_eoas: Some(true),
                eoas_from: Some(s("2021-05-03")),
                ..rel()
            },
            c(Red, Some(Eol), Some("2024-10-07"), None),
        ),
        (
            "eol in 24 days",
            Release {
                eol_from: s("2026-11-12"),
                ..rel()
            },
            c(Yellow, Some(Eol), Some("2026-11-12"), Some(24)),
        ),
        (
            "eol in exactly 30 days",
            Release {
                eol_from: s("2026-11-18"),
                ..rel()
            },
            c(Yellow, Some(Eol), Some("2026-11-18"), Some(30)),
        ),
        (
            "eol in 31 days, no eoas",
            Release {
                eol_from: s("2026-11-19"),
                ..rel()
            },
            c(Ok, None, None, None),
        ),
        (
            "yellow beats orange",
            Release {
                eol_from: s("2026-11-12"),
                is_eoas: Some(true),
                eoas_from: Some(s("2024-01-01")),
                ..rel()
            },
            c(Yellow, Some(Eol), Some("2026-11-12"), Some(24)),
        ),
        (
            "eoas past, eol far",
            Release {
                eol_from: s("2027-04-30"),
                is_eoas: Some(true),
                eoas_from: Some(s("2025-10-21")),
                ..rel()
            },
            c(Orange, Some(Eoas), Some("2025-10-21"), None),
        ),
        (
            "eoas date reached today",
            Release {
                eol_from: s("2029-10-31"),
                eoas_from: Some(s("2026-10-19")),
                ..rel()
            },
            c(Orange, Some(Eoas), Some("2026-10-19"), None),
        ),
        (
            "eoas within 30d is not yellow",
            Release {
                eol_from: s("2030-01-01"),
                is_eoas: Some(false),
                eoas_from: Some(s("2026-11-01")),
                ..rel()
            },
            c(Ok, None, None, None),
        ),
        (
            "no eoas fields",
            Release {
                eol_from: s("2030-01-01"),
                ..rel()
            },
            c(Ok, None, None, None),
        ),
        ("null eol, not eol", rel(), c(Ok, None, None, None)),
    ];
    for (n, r, expected) in cases {
        assert_eq!(classify(&r, T, &tiers()), expected, "{n}");
    }
}

#[test]
fn disabled_tier_yields_ok() {
    let mut off = tiers();
    off.red.enabled = false;
    let r = Release {
        is_eol: true,
        eol_from: s("2024-10-07"),
        is_eoas: Some(true),
        eoas_from: Some(s("2021-01-01")),
        ..rel()
    };
    assert_eq!(classify(&r, T, &off), c(Tier::Ok, None, None, None));
    let mut y_off = tiers();
    y_off.yellow.enabled = false;
    let r = Release {
        eol_from: s("2026-11-12"),
        is_eoas: Some(true),
        eoas_from: Some(s("2024-01-01")),
        ..rel()
    };
    assert_eq!(classify(&r, T, &y_off), c(Tier::Ok, None, None, None));
}

#[test]
fn respects_custom_yellow_days() {
    let mut t = tiers();
    t.yellow.days = 90;
    assert_eq!(
        classify(
            &Release {
                eol_from: s("2027-01-01"),
                ..rel()
            },
            T,
            &t
        )
        .tier,
        Tier::Yellow
    );
}
