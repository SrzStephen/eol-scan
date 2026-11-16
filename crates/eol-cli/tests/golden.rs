//! Byte-for-byte parity with the TypeScript CLI: `golden/<repo>.{json,sarif,txt}` were captured from
//! the TS CLI (0.2.0) running in each `fixtures/repos/<repo>` as
//! `eol-scan --offline --today 2026-01-01 --format <fmt> .` with `NO_COLOR=1`, an offline cache seeded
//! from `fixtures/catalog.json` (meta `fetchedAt` 2026-01-01T00:00:00.000Z) and the wall clock frozen at
//! that same instant, so the catalog is fresh (`stale: false`).
//!
//! The goldens are frozen: the TS CLI and its capture scripts (`scripts/capture-golden.mjs`,
//! `scripts/freeze-date.mjs`) were removed at the cut-over and live on only in git history. A
//! deliberate output change now means editing `golden/` by hand (and saying so in the changelog).
//!
//! The in-process runs mirror that exactly (the injected clock is the frozen one). The binary runs
//! cannot freeze the clock, so they only cover the formats that do not report staleness (SARIF,
//! table), plus the bad-config contract.

mod common;

use std::path::Path;
use std::process::Command;

use common::*;
use eol_core::host::Timestamp;

const FROZEN: &str = "2026-01-01T00:00:00.000Z";
const FORMATS: [(&str, &str); 3] = [("json", "json"), ("sarif", "sarif"), ("table", "txt")];

fn repos() -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(fixtures().join("repos"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

fn golden(name: &str) -> Option<String> {
    std::fs::read_to_string(repo_root().join("golden").join(name)).ok()
}

/// The bad-config message is the TOML parser's own (smol-toml vs the `toml` crate): compare up to and
/// including the position and the `Invalid TOML document:` prefix only.
fn stderr_head(s: &str) -> &str {
    let end = s
        .find("Invalid TOML document:")
        .map(|i| i + "Invalid TOML document:".len())
        .unwrap_or(s.len());
    &s[..end]
}

fn check_bad_config(repo: &str, code: i32, out: &str, err: &str) {
    let exit: i32 = golden(&format!("{repo}.exit"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(code, exit, "{repo}: exit code");
    assert_eq!(out, "", "{repo}: stdout");
    let root = format!("{}/", repo_root().to_string_lossy());
    let err = err.replace(&root, "<root>/");
    let want = golden(&format!("{repo}.stderr")).unwrap();
    assert_eq!(stderr_head(&err), stderr_head(&want), "{repo}: stderr");
}

#[test]
fn golden_in_process() {
    let repos = repos();
    assert!(repos.len() >= 6, "fixture repos missing");
    for repo in &repos {
        for (format, ext) in FORMATS {
            let cache = seeded_cache(FROZEN);
            let r = cli_with(
                &[
                    "--offline",
                    "--today",
                    "2026-01-01",
                    "--format",
                    format,
                    ".",
                ],
                CliOptions {
                    cwd: Some(fixtures().join("repos").join(repo)),
                    env: env(&[
                        ("EOL_SCAN_CACHE_DIR", &cache.path().to_string_lossy()),
                        ("NO_COLOR", "1"),
                    ]),
                    now: Timestamp(ms(FROZEN)),
                    load_catalog: Some(None),
                    ..CliOptions::default()
                },
            );
            if golden(&format!("{repo}.exit")).is_some() {
                check_bad_config(repo, r.code, &r.out, &r.err);
                continue;
            }
            let want = golden(&format!("{repo}.{ext}")).unwrap();
            assert_eq!(r.err, "", "{repo}.{ext}: stderr");
            assert_eq!(r.code, 0, "{repo}.{ext}: exit");
            assert_eq!(r.out, want, "{repo}.{ext} differs from golden");
        }
    }
}

fn bin(cwd: &Path, args: &[&str], cache: &Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_eol-scan"))
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .env("EOL_SCAN_CACHE_DIR", cache)
        .env("NO_COLOR", "1")
        .env("HOME", cache)
        .output()
        .unwrap()
}

#[test]
fn golden_binary() {
    for repo in repos() {
        let cwd = fixtures().join("repos").join(&repo);
        for (format, ext) in [("sarif", "sarif"), ("table", "txt")] {
            let cache = seeded_cache(FROZEN);
            let o = bin(
                &cwd,
                &[
                    "--offline",
                    "--today",
                    "2026-01-01",
                    "--format",
                    format,
                    ".",
                ],
                cache.path(),
            );
            let out = String::from_utf8(o.stdout).unwrap();
            let err = String::from_utf8(o.stderr).unwrap();
            if golden(&format!("{repo}.exit")).is_some() {
                check_bad_config(&repo, o.status.code().unwrap(), &out, &err);
                continue;
            }
            assert_eq!(
                o.status.code(),
                Some(0),
                "{repo}.{ext}: exit; stderr: {err}"
            );
            assert_eq!(
                out,
                golden(&format!("{repo}.{ext}")).unwrap(),
                "{repo}.{ext} differs from golden"
            );
            // The real clock is later than the frozen one, so the cache is stale: warned on stderr only.
            for line in err.lines() {
                assert!(
                    line.starts_with("eol-scan: warning: endoflife.date data is "),
                    "{repo}: unexpected stderr {line}"
                );
            }
        }
    }
}
