mod common;
use common::{fixture_catalog, fixture_raw};
use eol_core::catalog::{aliases_json, check_aliases, normalise_purl};
use eol_core::types::Ecosystem;
use eol_core::types::Ecosystem::*;

#[test]
fn gets_products_by_name() {
    assert_eq!(fixture_catalog().get("python").unwrap().label, "Python");
}

#[test]
fn resolve_table() {
    let cat = fixture_catalog();
    let cases: Vec<(Ecosystem, &str, &str)> = vec![
        (Docker, "python", "python"),
        (Docker, "library/python", "python"),
        (Docker, "docker.io/library/node", "nodejs"),
        (Docker, "postgres", "postgresql"),
        (Docker, "alpine", "alpine-linux"),
        (Docker, "mcr.microsoft.com/dotnet/aspnet", "dotnet"),
        (Npm, "@angular/core", "angular"),
        (Npm, "next", "nextjs"),
        (Pypi, "Django", "django"),
        (Gem, "rails", "rails"),
        (Maven, "org.springframework.boot/spring-boot", "spring-boot"),
        (Composer, "laravel/framework", "laravel"),
        (Runtime, "node", "nodejs"),
        (Runtime, "golang", "go"),
        (Docker, "library/alpine", "alpine-linux"),
        (Docker, "docker.io/library/ubuntu", "ubuntu"),
    ];
    for (eco, name, product) in cases {
        assert_eq!(
            cat.resolve(eco, name).map(|p| p.name.as_str()),
            Some(product),
            "{name}"
        );
    }
}

#[test]
fn untracked_libraries() {
    assert!(fixture_catalog().resolve(Npm, "left-pad").is_none());
}

#[test]
fn purl_normalisation() {
    assert_eq!(
        normalise_purl("pkg:npm/%40angular/core@15.2.0"),
        "pkg:npm/@angular/core"
    );
    assert_eq!(
        normalise_purl("pkg:docker/library/python?tag=3.8"),
        "pkg:docker/python"
    );
    assert_eq!(normalise_purl("pkg:PyPI/Django"), "pkg:pypi/django");
}

#[test]
fn ubuntu_codenames() {
    let cat = fixture_catalog();
    let cn = cat.codenames("ubuntu");
    assert_eq!(
        cn.iter()
            .find(|(k, _)| k == "jammy")
            .map(|(_, v)| v.as_str()),
        Some("22.04")
    );
    assert!(cat.codenames("nope").is_empty());
}

#[test]
fn reports_alias_targets_missing() {
    let a = serde_json::json!({ "npm": { "next": "nextjs", "foo": "no-such-product" } });
    assert_eq!(
        check_aliases(&fixture_raw(), &a, &["nodejs"]),
        vec![r#"aliases.npm["foo"] → "no-such-product" not in catalog"#]
    );
}

#[test]
fn reports_detector_products_missing() {
    let a = serde_json::json!({});
    assert_eq!(
        check_aliases(&fixture_raw(), &a, &["nodejs", "no-such-detector-product"]),
        vec![r#"detector product "no-such-detector-product" not in catalog"#]
    );
}

// The TS test also passes DETECTOR_PRODUCTS (detectors are ported in a later task); aliases only here.
#[test]
fn committed_aliases_pass_against_fixture() {
    assert_eq!(
        check_aliases(&fixture_raw(), &aliases_json(), &[]),
        Vec::<String>::new()
    );
}
