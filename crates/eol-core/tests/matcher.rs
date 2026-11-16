mod common;
use common::fixture_catalog;
use eol_core::matcher::match_cycle;

#[test]
fn cycles() {
    let cat = fixture_catalog();
    let cases = [
        ("python", "3.12.4", "3.12"),
        ("python", "3.8", "3.8"),
        ("nodejs", "20.11.1", "20"),
        ("nodejs", "16", "16"),
        ("ubuntu", "22.04", "22.04"),
        ("debian", "bookworm", "12"),
        ("debian", "Bookworm", "12"),
        ("aws-lambda", "nodejs16.x", "nodejs16.x"),
        (
            "github-actions-runner-images",
            "ubuntu-22.04",
            "ubuntu-22.04",
        ),
        ("windows-server", "2022", "2022"),
        ("dotnet", "6.0", "6"),
        ("alpine-linux", "3.18.4", "3.18"),
        ("python", "3", "3.15"),
        ("nodejs", "latest", "26"),
        ("nodejs", "lts", "24"),
    ];
    for (p, v, cycle) in cases {
        let cn = cat.codenames(p);
        let got = match_cycle(cat.get(p).unwrap(), v, &cn).map(|r| r.name.as_str());
        assert_eq!(got, Some(cycle), "{p} {v}");
    }
}

#[test]
fn ubuntu_codename_via_aliases() {
    let cat = fixture_catalog();
    let cn = cat.codenames("ubuntu");
    assert_eq!(
        match_cycle(cat.get("ubuntu").unwrap(), "jammy", &cn)
            .unwrap()
            .name,
        "22.04"
    );
}

#[test]
fn does_not_match_across_dot_boundary() {
    let cat = fixture_catalog();
    assert_eq!(
        match_cycle(cat.get("python").unwrap(), "3.1", &[])
            .unwrap()
            .name,
        "3.1"
    );
}

#[test]
fn unknown_version() {
    let cat = fixture_catalog();
    assert!(match_cycle(cat.get("python").unwrap(), "9.9", &[]).is_none());
}
