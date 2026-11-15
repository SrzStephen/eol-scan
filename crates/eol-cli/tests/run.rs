//! Port of `packages/cli/test/run.test.ts`, plus the flag table / `--help` / usage-error contract of
//! `packages/cli/src/run.ts` (commander), captured from the TS CLI.

mod common;

use std::process::Command;

use common::*;
use eol_cli::cache::{CatalogLoad, CatalogUnavailableError};

const TODAY: [&str; 2] = ["--today", "2026-10-19"];

fn args<'a>(extra: &[&'a str]) -> Vec<&'a str> {
    let mut v: Vec<&str> = TODAY.to_vec();
    v.extend_from_slice(extra);
    v
}

fn tmpdir() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

#[test]
fn report_only_by_default() {
    assert_eq!(cli(&args(&[&repo("basic")])).code, 0);
}

#[test]
fn fail_on_levels() {
    let basic = repo("basic");
    for (lvl, code) in [("red", 1), ("yellow", 1), ("orange", 1), ("none", 0)] {
        let flag = format!("--fail-on={lvl}");
        assert_eq!(cli(&args(&[&flag, &basic])).code, code, "{lvl}");
    }
    assert_eq!(
        cli(&args(&["--fail-on=yellow", &repo("orange-only")])).code,
        0
    );
    assert_eq!(
        cli(&args(&["--fail-on=orange", &repo("orange-only")])).code,
        1
    );
    assert_eq!(
        cli(&args(&["--fail-on", "orange", &repo("orange-only")])).code,
        1
    );
}

#[test]
fn ignored_items_never_fail_the_run() {
    let dir = tmpdir();
    std::fs::write(dir.path().join(".nvmrc"), "16\n").unwrap();
    std::fs::write(
        dir.path().join(".eolrc.toml"),
        "[[ignore]]\nproduct = \"nodejs\"\ncycle = \"16\"\nreason = \"pinned by vendor\"\n",
    )
    .unwrap();
    let r = cli(&args(&["--fail-on=orange", &dir.path().to_string_lossy()]));
    assert_eq!(r.code, 0);
    assert!(r.out.contains("1 ignored"), "{}", r.out);
    // The ignore has no `until`: warned with the config path and 1-based line.
    let cfg = dir.path().join(".eolrc.toml");
    assert!(r.err.contains(&format!(
        "eol-scan: warning: {}:1: Ignore entry has no `until` or `reason`; add them so the suppression is reviewed.\n",
        cfg.to_string_lossy()
    )), "{}", r.err);
}

#[test]
fn config_error_exits_2_with_position() {
    let r = cli(&[&repo("bad-config")]);
    assert_eq!(r.code, 2);
    assert!(r.err.starts_with("eol-scan: "), "{}", r.err);
    assert!(r.err.contains(".eolrc.toml:1:"), "{}", r.err);
}

#[test]
fn missing_config_file_exits_2() {
    let r = cli(&args(&[
        "--config",
        "/nonexistent/.eolrc.toml",
        &repo("basic"),
    ]));
    assert_eq!(r.code, 2);
    assert_eq!(
        r.err,
        "eol-scan: ENOENT: no such file or directory, open '/nonexistent/.eolrc.toml'\n"
    );
}

#[test]
fn catalog_unavailable_exits_2_with_hint() {
    let r = cli_with(
        &[&repo("basic")],
        CliOptions {
            env: env(&[("EOL_SCAN_CACHE_DIR", "/tmp/eol-cache-x")]),
            load_catalog: Some(Some(Box::new(|_| {
                Err(CatalogUnavailableError(
                    "No cached endoflife.date data is available and offline mode is on.".into(),
                ))
            }))),
            ..CliOptions::default()
        },
    );
    assert_eq!(r.code, 2);
    assert_eq!(
        r.err,
        "eol-scan: No cached endoflife.date data is available and offline mode is on.\nHint: connect to the network once to populate the cache (/tmp/eol-cache-x), then retry; drop --offline if it is set.\n"
    );
}

#[test]
fn offline_without_cache_uses_real_loader() {
    let dir = tmpdir();
    let r = cli_with(
        &args(&["--offline", &repo("basic")]),
        CliOptions {
            env: env(&[("EOL_SCAN_CACHE_DIR", &dir.path().to_string_lossy())]),
            load_catalog: Some(None),
            ..CliOptions::default()
        },
    );
    assert_eq!(r.code, 2);
    assert!(
        r.err.starts_with(
            "eol-scan: No cached endoflife.date data is available and offline mode is on.\nHint: "
        ),
        "{}",
        r.err
    );
}

#[test]
fn bad_ssl_cert_file_exits_2() {
    let r = cli_with(
        &[&repo("basic")],
        CliOptions {
            env: env(&[("SSL_CERT_FILE", "/nonexistent/ca.pem")]),
            ..CliOptions::default()
        },
    );
    assert_eq!(r.code, 2);
    assert_eq!(r.err, "eol-scan: SSL_CERT_FILE /nonexistent/ca.pem could not be read or contains no PEM certificates.\n");
}

#[test]
fn usage_errors_exit_2() {
    let basic = repo("basic");
    let cases: [(&[&str], &str); 8] = [
        (&["--fail-on=purple", &basic], "eol-scan: option '--fail-on <level>' argument 'purple' is invalid. Allowed choices are none, orange, yellow, red.\n"),
        (&["--format", "xml", &basic], "eol-scan: option '--format <fmt>' argument 'xml' is invalid. Allowed choices are table, json, sarif.\n"),
        (&["--today", "yesterday", &basic], "eol-scan: --today must be YYYY-MM-DD, got \"yesterday\"\n"),
        (&["--bogus"], "eol-scan: unknown option '--bogus'\n"),
        (&["--output"], "eol-scan: option '--output <file>' argument missing\n"),
        (&["--offline=1"], "eol-scan: unknown option '--offline=1'\n(Did you mean --offline?)\n"),
        (&["--fail", "red"], "eol-scan: unknown option '--fail'\n(Did you mean --fail-on?)\n"),
        (&["-x", &basic], "eol-scan: unknown option '-x'\n"),
    ];
    for (argv, want) in cases {
        let r = cli(argv);
        assert_eq!(r.code, 2, "{argv:?}");
        assert_eq!(r.err, want, "{argv:?}");
        assert_eq!(r.out, "", "{argv:?}");
    }
}

#[test]
fn json_format_is_versioned() {
    let r = cli(&args(&["--format", "json", &repo("basic")]));
    let j: serde_json::Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(j["version"], 1);
    let i = &j["items"][0];
    assert_eq!(
        (
            i["file"].as_str(),
            i["product"].as_str(),
            i["cycle"].as_str(),
            i["tier"].as_str()
        ),
        (Some(".nvmrc"), Some("nodejs"), Some("16"), Some("red"))
    );
    assert_eq!(
        j["catalog"],
        serde_json::json!({ "fetchedAt": "2026-10-19T00:00:00.000Z", "stale": false })
    );
}

#[test]
fn output_writes_file_instead_of_stdout() {
    let dir = tmpdir();
    let file = dir.path().join("r.json");
    let r = cli(&args(&[
        "--format",
        "json",
        "--output",
        &file.to_string_lossy(),
        &repo("basic"),
    ]));
    assert_eq!(r.code, 0);
    assert_eq!(r.out, "");
    let j: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    assert_eq!(j["version"], 1);
}

#[test]
fn output_to_a_directory_is_a_usage_error() {
    let dir = tmpdir();
    let d = dir.path().to_string_lossy().into_owned();
    let r = cli(&args(&["--output", &d, &repo("basic")]));
    assert_eq!(r.code, 2);
    assert_eq!(
        r.err,
        format!(
            "eol-scan: Could not write {d}: EISDIR: illegal operation on a directory, open '{d}'\n"
        )
    );
}

#[test]
fn file_paths_scan_only_those() {
    let rel = "fixtures/repos/basic";
    let dir = tmpdir();
    let empty = dir.path().join(".eolrc.toml");
    std::fs::write(&empty, "").unwrap();
    let py = format!("{rel}/.python-version");
    let r = cli(&args(&[
        "--config",
        &empty.to_string_lossy(),
        "--format",
        "json",
        &py,
        "README.md",
    ]));
    assert_eq!(r.code, 0, "{}", r.err);
    let j: serde_json::Value = serde_json::from_str(&r.out).unwrap();
    let files: Vec<&str> = j["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["file"].as_str().unwrap())
        .collect();
    assert_eq!(files, [py.as_str()]);
}

#[test]
fn several_directories_get_prefixed_paths() {
    let r = cli(&args(&[
        "--format",
        "json",
        "fixtures/repos/basic",
        "fixtures/repos/orange-only",
    ]));
    assert_eq!(r.code, 0, "{}", r.err);
    let j: serde_json::Value = serde_json::from_str(&r.out).unwrap();
    let files: Vec<&str> = j["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["file"].as_str().unwrap())
        .collect();
    assert_eq!(
        files,
        [
            "fixtures/repos/basic/.nvmrc",
            "fixtures/repos/basic/.python-version",
            "fixtures/repos/orange-only/.python-version"
        ]
    );
}

#[test]
fn every_path_nonexistent_is_an_empty_result() {
    let dir = tmpdir();
    let gone = dir.path().join("deleted.txt");
    let r = cli(&args(&["--format", "json", &gone.to_string_lossy()]));
    assert_eq!(r.code, 0);
    let j: serde_json::Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(j["items"], serde_json::json!([]));
}

#[test]
fn warns_on_stale_catalog() {
    let r = cli_with(
        &[&repo("basic")],
        CliOptions {
            load_catalog: Some(Some(Box::new(|_| {
                Ok(CatalogLoad {
                    raw: fixture_catalog(),
                    fetched_at: "2026-10-01T00:00:00.000Z".into(),
                    stale: true,
                    warning: Some("endoflife.date data is 18 days old".into()),
                })
            }))),
            ..CliOptions::default()
        },
    );
    assert!(
        r.err
            .lines()
            .any(|l| l == "eol-scan: warning: endoflife.date data is 18 days old"),
        "{}",
        r.err
    );
}

#[test]
fn debug_tls_prints_trust_sources() {
    let r = cli(&["--debug-tls", "--offline", &repo("basic")]);
    let ok = r.err.lines().any(|l| {
        let l = l
            .strip_prefix("trust: system (")
            .or_else(|| l.strip_prefix("trust: linux-bundle "));
        l.is_some_and(|rest| rest.ends_with(" certificates)"))
    });
    assert!(ok, "{}", r.err);
}

#[test]
fn table_hint() {
    const HINT: &str = "Gate CI with --fail-on red";
    let basic = repo("basic");
    let tty = |env_: &[(&str, &str)], extra: &[&str]| {
        let mut a = args(extra);
        a.push(&basic);
        cli_with(
            &a,
            CliOptions {
                is_tty: true,
                env: env(env_),
                ..CliOptions::default()
            },
        )
    };
    assert!(tty(&[], &[]).out.contains(HINT));
    assert!(!cli(&args(&[&basic])).out.contains(HINT));
    let dir = tmpdir();
    let file = dir.path().join("out.txt");
    tty(&[], &["--output", &file.to_string_lossy()]);
    assert!(!std::fs::read_to_string(&file).unwrap().contains(HINT));
    let r = tty(&[("NO_COLOR", "1")], &[]);
    assert!(r.out.contains(HINT));
    assert!(!r.out.contains('\u{1b}'));
    assert!(tty(&[], &[]).out.contains('\u{1b}'));
}

#[test]
fn version_prints_and_exits_0() {
    for flag in ["--version", "-V"] {
        let r = cli(&[flag]);
        assert_eq!(r.code, 0);
        assert_eq!(r.out, "0.3.0\n");
    }
}

/// `fetching` from run.test.ts: a loader that performs one (failing, loopback-only) fetch.
fn fetching() -> LoadFn {
    Box::new(|o| {
        let _ = (o.fetch)("http://127.0.0.1:9/x", &vec![]);
        Ok(CatalogLoad {
            raw: fixture_catalog(),
            fetched_at: "2026-10-19T00:00:00.000Z".into(),
            stale: false,
            warning: None,
        })
    })
}

#[test]
fn progress_only_when_stderr_is_a_tty_and_a_fetch_happens() {
    let basic = repo("basic");
    let r = cli_with(
        &args(&[&basic]),
        CliOptions {
            stderr_is_tty: true,
            load_catalog: Some(Some(fetching())),
            ..CliOptions::default()
        },
    );
    assert!(r.err.contains("fetching endoflife.date data…"));
    assert!(r.err.contains("\r\x1b[2K"));
    let r = cli_with(
        &args(&[&basic]),
        CliOptions {
            stderr_is_tty: true,
            ..CliOptions::default()
        },
    );
    assert!(!r.err.contains("fetching"));
    let r = cli_with(
        &args(&[&basic]),
        CliOptions {
            stderr_is_tty: false,
            load_catalog: Some(Some(fetching())),
            ..CliOptions::default()
        },
    );
    assert_eq!(r.err, "");
    let r = cli_with(
        &args(&["--fail-on=red", &basic]),
        CliOptions {
            stderr_is_tty: true,
            load_catalog: Some(Some(fetching())),
            ..CliOptions::default()
        },
    );
    assert_eq!(r.code, 1);
}

// ---- flag table, --help and commander parsing (captured from the TS CLI) ----

/// `eol-scan --help` from the TS CLI (commander 15), verbatim.
const HELP: &str = "Usage: eol-scan [options] [paths...]

Scan a repository for end-of-life software versions

Arguments:
  paths              directories or files to scan (default: current directory)

Options:
  --fail-on <level>  exit 1 when findings at or above this level exist (choices:
                     \"none\", \"orange\", \"yellow\", \"red\", default: \"none\")
  --format <fmt>     output format (choices: \"table\", \"json\", \"sarif\", default:
                     \"table\")
  --output <file>    write the report to a file instead of stdout
  --offline          use cached endoflife.date data only
  --refresh          ignore the cache TTL and refetch
  --config <path>    path to an .eolrc.toml
  --today <date>     treat this YYYY-MM-DD date as today
  --debug-tls        print the TLS trust sources to stderr
  -V, --version      output the version number
  -h, --help         display help for command
";

/// The option table of run.ts: (flag, takes a value).
const FLAGS: [(&str, bool); 10] = [
    ("--fail-on", true),
    ("--format", true),
    ("--output", true),
    ("--offline", false),
    ("--refresh", false),
    ("--config", true),
    ("--today", true),
    ("--debug-tls", false),
    ("--version", false),
    ("--help", false),
];

#[test]
fn help_lists_every_flag() {
    for flag in ["--help", "-h"] {
        let r = cli(&[flag]);
        assert_eq!(r.code, 0);
        assert_eq!(r.out, HELP);
        assert_eq!(r.err, "");
    }
    for (flag, value) in FLAGS {
        assert!(HELP.contains(flag), "{flag}");
        if value {
            assert!(HELP.contains(&format!("{flag} <")), "{flag} takes a value");
        }
    }
}

#[test]
fn commander_parsing_quirks() {
    // Help anywhere among unknown options wins; version is acted on as soon as it is parsed.
    for argv in [
        &["--help", "--bogus"][..],
        &["--bogus", "--help"],
        &["--bogus", "-h"],
    ] {
        let r = cli(argv);
        assert_eq!((r.code, r.out.as_str()), (0, HELP), "{argv:?}");
    }
    for argv in [
        &["--version", "--bogus"][..],
        &["--bogus", "--version"],
        &["-Vh"],
        &["-V=1"],
    ] {
        let r = cli(argv);
        assert_eq!((r.code, r.out.as_str()), (0, "0.3.0\n"), "{argv:?}");
    }
    let r = cli(&["-hV"]);
    assert_eq!(
        (r.code, r.err.as_str()),
        (2, "eol-scan: unknown option '-hV'\n")
    );
    // An invalid choice is reported before help is considered.
    let r = cli(&["--fail-on=purple", "--help"]);
    assert_eq!(r.code, 2);
    // A value-taking option consumes the next argument even when it looks like a flag.
    let r = cli(&args(&["--fail-on", "--offline", &repo("basic")]));
    assert_eq!(r.err, "eol-scan: option '--fail-on <level>' argument '--offline' is invalid. Allowed choices are none, orange, yellow, red.\n");
    // After `--`, everything is a path.
    let r = cli(&args(&["--format", "json", "--", "--bogus"]));
    assert_eq!(r.code, 0, "{}", r.err);
    // Last value wins.
    assert_eq!(
        cli(&args(&["--fail-on=red", "--fail-on=none", &repo("basic")])).code,
        0
    );
    let r = cli(&["--help=1"]);
    assert_eq!(
        r.err,
        "eol-scan: unknown option '--help=1'\n(Did you mean --help?)\n"
    );
    let r = cli(&["--formt", "json"]);
    assert_eq!(
        r.err,
        "eol-scan: unknown option '--formt'\n(Did you mean --format?)\n"
    );
    let r = cli(&["--of"]);
    assert_eq!(r.err, "eol-scan: unknown option '--of'\n");
}

#[test]
fn binary_help_version_and_usage_exit_codes() {
    let run = |a: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_eol-scan"))
            .args(a)
            .env_clear()
            .output()
            .unwrap()
    };
    let o = run(&["--help"]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(String::from_utf8(o.stdout).unwrap(), HELP);
    let o = run(&["--version"]);
    assert_eq!(String::from_utf8(o.stdout).unwrap(), "0.3.0\n");
    let o = run(&["--bogus"]);
    assert_eq!(o.status.code(), Some(2));
    assert_eq!(
        String::from_utf8(o.stderr).unwrap(),
        "eol-scan: unknown option '--bogus'\n"
    );
}
