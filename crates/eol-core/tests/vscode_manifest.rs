//! The extension's `activationEvents` (packages/vscode/package.json) must hold a `workspaceContains`
//! event for every detector glob, then the config file and the view. Formerly a vitest check against
//! the TypeScript `allDetectors`; the detectors now live here.

use eol_core::detectors::all_detectors;

/// Expands every `{a,b}` group, so the manifest's `**/x.{yml,yaml}` (VS Code globs have no extglob)
/// and the detectors' separate `**/x.yml` / `**/x.yaml` compare equal.
fn expand(g: &str) -> Vec<String> {
    let Some(open) = g.find('{') else {
        return vec![g.to_string()];
    };
    let close = open + g[open..].find('}').unwrap();
    g[open + 1..close]
        .split(',')
        .flat_map(|alt| expand(&format!("{}{alt}{}", &g[..open], &g[close + 1..])))
        .collect()
}

fn sorted_expansion<'a>(globs: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut v: Vec<String> = globs.flat_map(expand).collect();
    v.sort();
    v.dedup();
    v
}

#[test]
fn activation_events_cover_every_detector_glob() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/vscode/package.json"
    );
    let pkg: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let got: Vec<&str> = pkg["activationEvents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let (globs, tail) = got.split_at(got.len() - 2);
    assert_eq!(
        tail,
        ["workspaceContains:**/.eolrc.toml", "onView:eol.tree"]
    );
    let globs: Vec<&str> = globs
        .iter()
        .map(|e| {
            e.strip_prefix("workspaceContains:")
                .unwrap_or_else(|| panic!("unexpected activation event {e}"))
        })
        .collect();
    assert!(
        globs.iter().all(|g| !g.contains("?(")),
        "extglob in {globs:?}"
    );
    let detectors = all_detectors();
    let want = sorted_expansion(detectors.iter().flat_map(|d| d.globs().iter().copied()));
    assert_eq!(sorted_expansion(globs.iter().copied()), want);
    for g in [
        "**/Gemfile",
        "**/requirements*.txt",
        "**/serverless.{yml,yaml}",
        "**/.github/workflows/*.{yml,yaml}",
        "**/rust-toolchain.toml",
        "**/package.json",
        "**/.nvmrc",
    ] {
        assert!(globs.contains(&g), "{g}");
    }
}
