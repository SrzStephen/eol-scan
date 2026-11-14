//! Port of `classify.ts`. Red -> yellow -> orange, first match wins; a disabled match yields ok.

use crate::dates::days_between;
use crate::types::{ClassKind, Classification, Release, Tier, TierConfig};

fn cls(
    tier: Tier,
    kind: Option<ClassKind>,
    date: Option<String>,
    days: Option<i64>,
) -> Classification {
    Classification {
        tier,
        kind,
        date,
        days_until: days,
    }
}

pub fn classify(release: &Release, today: &str, tiers: &TierConfig) -> Classification {
    let eol = release.eol_from.as_deref();
    if release.is_eol || eol.is_some_and(|e| e <= today) {
        if !tiers.red.enabled {
            return cls(Tier::Ok, None, None, None);
        }
        return cls(Tier::Red, Some(ClassKind::Eol), eol.map(String::from), None);
    }
    if let Some(e) = eol {
        // NaN (unparsable date) compares false in the TS version; `None` does the same here.
        if let Some(days_until) = days_between(today, e) {
            if days_until <= i64::from(tiers.yellow.days) {
                if !tiers.yellow.enabled {
                    return cls(Tier::Ok, None, None, None);
                }
                return cls(
                    Tier::Yellow,
                    Some(ClassKind::Eol),
                    Some(e.to_string()),
                    Some(days_until),
                );
            }
        }
    }
    let eoas = release.eoas_from.as_ref().and_then(|o| o.as_deref());
    if release.is_eoas == Some(true) || eoas.is_some_and(|e| e <= today) {
        if !tiers.orange.enabled {
            return cls(Tier::Ok, None, None, None);
        }
        return cls(
            Tier::Orange,
            Some(ClassKind::Eoas),
            eoas.map(String::from),
            None,
        );
    }
    cls(Tier::Ok, None, None, None)
}
