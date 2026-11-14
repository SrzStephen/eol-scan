#![allow(dead_code)]
use eol_core::catalog::Catalog;
use eol_core::types::*;

pub fn fixture_catalog() -> Catalog {
    Catalog::build(fixture_raw())
}

pub fn fixture_raw() -> RawCatalogFile {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/catalog.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

pub fn tiers() -> TierConfig {
    TierConfig {
        red: TierSetting {
            enabled: true,
            severity: Severity::Error,
        },
        yellow: YellowSetting {
            enabled: true,
            severity: Severity::Warning,
            days: 30,
        },
        orange: TierSetting {
            enabled: true,
            severity: Severity::Information,
        },
    }
}

pub fn rel() -> Release {
    Release {
        name: "x".into(),
        codename: None,
        label: "x".into(),
        release_date: "2020-01-01".into(),
        is_lts: false,
        is_eol: false,
        eol_from: None,
        is_eoas: None,
        eoas_from: None,
        is_maintained: true,
        latest: None,
    }
}
