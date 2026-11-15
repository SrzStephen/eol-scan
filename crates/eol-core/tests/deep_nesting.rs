//! Pathologically deep nesting (~100k open brackets / elements) must give a scan error, not a stack
//! overflow. The WASM build runs on a small stack, where an overflow traps and kills the extension
//! worker, so every parser and tree walk the engine uses on untrusted files is driven here on a
//! thread with a bounded stack.

mod common;

use common::fixture_catalog;
use eol_core::config::{default_config, parse_config};
use eol_core::engine::{scan, ScanOptions};
use eol_core::host::MemoryHost;

const DEPTH: usize = 100_000;
/// The wasm32 default stack is 1 MiB; debug frames are much larger than release-wasm ones.
const STACK: usize = 1024 * 1024;

fn on_small_stack<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(f)
        .unwrap()
        .join()
        .expect("thread panicked (or overflowed)")
}

fn deep(open: &str) -> String {
    open.repeat(DEPTH)
}

fn balanced(open: &str, inner: &str, close: &str) -> String {
    format!("{}{inner}{}", deep(open), deep(close))
}

/// Every detector file type, each nested ~100k levels deep.
fn files() -> Vec<(&'static str, String)> {
    let brackets = deep("[");
    let braces = deep("{\"a\":");
    // `- - - 1` is a block sequence nested once per dash: no flow-level cap applies.
    let block_seq = format!("{}1\n", deep("- "));
    let indented = (0..3_000)
        .map(|i| format!("{}- \n", " ".repeat(i)))
        .collect::<String>();
    vec![
        ("compose.yml", brackets.clone()),
        ("compose.yaml", format!("services: {braces}")),
        ("docker-compose.yml", block_seq.clone()),
        ("values.yaml", indented),
        (".gitlab-ci.yml", block_seq.clone()),
        (".github/workflows/ci.yml", block_seq.clone()),
        ("serverless.yml", balanced("[", "1", "]")),
        ("template.yaml", block_seq.clone()),
        ("pnpm-lock.yaml", block_seq),
        (".devcontainer/devcontainer.json", brackets.clone()),
        ("package.json", balanced("[", "1", "]")),
        ("composer.json", brackets.clone()),
        ("composer.lock", brackets.clone()),
        ("package-lock.json", brackets.clone()),
        ("packages.lock.json", brackets.clone()),
        ("global.json", braces),
        ("Pipfile.lock", brackets.clone()),
        ("pyproject.toml", format!("a = {brackets}")),
        ("mise.toml", format!("a = {brackets}")),
        ("rust-toolchain.toml", format!("a = {}", deep("{a = "))),
        ("uv.lock", format!("a = {brackets}")),
        ("poetry.lock", format!("a = {brackets}")),
        ("pom.xml", balanced("<a>", "x", "</a>")),
        ("app.csproj", deep("<a>")),
        ("Directory.Build.props", balanced("<a>", "x", "</a>")),
        ("main.tf", format!("a = {brackets}")),
    ]
}

#[test]
fn deeply_nested_files_give_scan_errors_not_stack_overflows() {
    let errors = on_small_stack(|| {
        let mut host = MemoryHost::new();
        for (name, text) in files() {
            host.add_file(&format!("/r/{name}"), &text);
        }
        let catalog = fixture_catalog();
        let res = scan(
            &host,
            &ScanOptions {
                root: "/r".into(),
                files: None,
                config: default_config(),
                catalog: &catalog,
                today: "2026-10-19".into(),
            },
        );
        res.errors
            .into_iter()
            .map(|e| (e.file, e.message))
            .collect::<Vec<_>>()
    });
    // Too-deep YAML is a syntax error; the other parsers have their own limits. Nothing crashes.
    for f in [
        "compose.yml",
        "compose.yaml",
        "docker-compose.yml",
        "values.yaml",
        ".gitlab-ci.yml",
        "serverless.yml",
        "template.yaml",
    ] {
        let hit = errors.iter().find(|(file, _)| file.ends_with(f));
        let (_, msg) =
            hit.unwrap_or_else(|| panic!("expected a scan error for {f}, got {errors:?}"));
        assert!(msg.contains("recursion limit exceeded"), "{f}: {msg}");
    }
}

#[test]
fn deeply_nested_config_is_a_config_error_not_a_stack_overflow() {
    let r = on_small_stack(|| parse_config(&format!("a = {}", deep("["))).is_err());
    assert!(r);
}

#[test]
fn deep_block_yaml_is_a_parse_error_with_a_position() {
    let e = on_small_stack(|| eol_core::yaml::parse_yaml(&format!("{}1", deep("- "))).unwrap_err());
    assert_eq!(e.message, "recursion limit exceeded");
    let p = e.position.expect("position");
    assert_eq!(
        (p.line, p.character as usize),
        (0, 2 * eol_core::yaml::MAX_DEPTH)
    );
}

#[test]
fn nesting_up_to_the_cap_still_parses_and_walks() {
    let n = eol_core::yaml::MAX_DEPTH;
    let text = format!("{}1\n", "- ".repeat(n));
    let count = on_small_stack(move || {
        let doc = eol_core::yaml::parse_yaml(&text).unwrap();
        let mut count = 0;
        doc.walk(&mut |_, _| count += 1);
        count
    });
    assert_eq!(count, n);
}
