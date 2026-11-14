mod common;
use common::{fixture_catalog, fixture_raw};
use eol_core::catalog::{aliases_json, check_aliases, normalise_purl};
use eol_core::detectors::DETECTOR_PRODUCTS;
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

#[test]
fn committed_aliases_pass_against_fixture() {
    assert_eq!(
        check_aliases(&fixture_raw(), &aliases_json(), DETECTOR_PRODUCTS),
        Vec::<String>::new()
    );
}

fn rust_sources(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            rust_sources(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// Port of the TS test: a catalog product id used as a string literal in a detector source must be
/// listed in `DETECTOR_PRODUCTS` (so the nightly alias check covers it). Unit-test modules
/// (`#[cfg(test)]`, always at the end of a file) are not detector code and are skipped.
#[test]
fn detector_products_covers_every_catalog_product_literal_used_in_detector_sources() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/detectors");
    // 'mysql' appears as an RDS engine name in terraform; the product used there is amazon-rds-mysql.
    let mut names: std::collections::HashSet<String> =
        fixture_raw().result.into_iter().map(|p| p.name).collect();
    names.remove("mysql");
    let literal = regex::Regex::new(r#""([a-z][a-z0-9.-]*)""#).unwrap();
    let mut files = Vec::new();
    rust_sources(&dir, &mut files);
    assert!(files.len() >= 10, "found the detector sources");
    let mut found = std::collections::BTreeSet::new();
    for f in files {
        let text = std::fs::read_to_string(&f).unwrap();
        let code = text.split("#[cfg(test)]").next().unwrap();
        for m in literal.captures_iter(code) {
            if names.contains(&m[1]) {
                found.insert(m[1].to_string());
            }
        }
    }
    let missing: Vec<_> = found
        .into_iter()
        .filter(|n| !DETECTOR_PRODUCTS.contains(&n.as_str()))
        .collect();
    assert_eq!(missing, Vec::<String>::new());
}
