use eol_core::types::*;

#[test]
fn tier_and_enums_serialize_lowercase() {
    assert_eq!(serde_json::to_string(&Tier::Red).unwrap(), "\"red\"");
    assert_eq!(
        serde_json::to_string(&Severity::Information).unwrap(),
        "\"information\""
    );
    assert_eq!(
        serde_json::to_string(&Source::Versionfile).unwrap(),
        "\"versionfile\""
    );
    assert_eq!(
        serde_json::to_string(&Ecosystem::Golang).unwrap(),
        "\"golang\""
    );
}

#[test]
fn release_roundtrips_camel_case() {
    let j = r#"{"name":"18","codename":null,"label":"18","releaseDate":"2022-04-19","isLts":true,"isEol":true,"eolFrom":"2025-04-30","isMaintained":false,"latest":{"name":"18.20.8","date":"2025-03-27","link":null}}"#;
    let rel: Release = serde_json::from_str(j).unwrap();
    assert!(rel.is_lts && rel.is_eol && rel.is_eoas.is_none() && rel.eoas_from.is_none());
    assert_eq!(serde_json::to_string(&rel).unwrap(), j);
    let j2 = r#"{"name":"1","codename":"x","label":"1","releaseDate":"d","isLts":false,"isEol":false,"eolFrom":null,"isEoas":false,"eoasFrom":null,"isMaintained":true,"latest":null}"#;
    let rel2: Release = serde_json::from_str(j2).unwrap();
    assert_eq!(rel2.eoas_from, Some(None));
    assert_eq!(serde_json::to_string(&rel2).unwrap(), j2);
}

#[test]
fn tier_config_and_classification_shapes() {
    let c = Classification {
        tier: Tier::Yellow,
        kind: Some(ClassKind::Eoas),
        date: Some("2026-01-01".into()),
        days_until: Some(5),
    };
    assert_eq!(
        serde_json::to_string(&c).unwrap(),
        r#"{"tier":"yellow","kind":"eoas","date":"2026-01-01","daysUntil":5}"#
    );
    let ok = Classification {
        tier: Tier::Ok,
        kind: None,
        date: None,
        days_until: None,
    };
    assert_eq!(serde_json::to_string(&ok).unwrap(), r#"{"tier":"ok"}"#);
    let t: TierConfig = serde_json::from_str(r#"{"red":{"enabled":true,"severity":"error"},"yellow":{"enabled":true,"severity":"warning","days":90},"orange":{"enabled":false,"severity":"hint"}}"#).unwrap();
    assert_eq!(t.yellow.days, 90);
}

#[test]
fn product_and_catalog_shape() {
    let j = r#"{"name":"nodejs","label":"Node.js","aliases":["node"],"identifiers":[{"type":"purl","id":"pkg:npm/node"}],"releases":[],"links":{"html":"https://x"}}"#;
    let p: Product = serde_json::from_str(j).unwrap();
    assert_eq!(serde_json::to_string(&p).unwrap(), j);
    let c: RawCatalogFile =
        serde_json::from_str(r#"{"schema_version":"1","generated_at":"t","total":0,"result":[]}"#)
            .unwrap();
    assert_eq!(c.total, 0);
}
