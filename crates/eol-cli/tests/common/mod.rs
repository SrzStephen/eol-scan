//! Shared helpers for the eol-cli integration tests (port of `packages/cli/test/helpers.ts`).
#![allow(dead_code)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use eol_cli::cache::{CatalogLoad, CatalogUnavailable, LoadCatalogOptions};
use eol_cli::run::{run_cli, CliDeps, CliIo};
use eol_core::engine::{IgnoredBy, InventoryItem, Matched, ScanResult};
use eol_core::host::Timestamp;
use eol_core::types::{Ecosystem, Position, Range, RawCatalogFile, Source, Tier};

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

pub fn fixtures() -> PathBuf {
    repo_root().join("fixtures")
}

pub fn repo(name: &str) -> String {
    fixtures()
        .join("repos")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

pub fn fixture_catalog() -> RawCatalogFile {
    let text = std::fs::read_to_string(fixtures().join("catalog.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

/// Milliseconds since the epoch for a UTC ISO date-time.
pub fn ms(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

/// `new Date(2026, 9, 19, 12)`: local noon on 2026-10-19.
pub fn local_noon_2026_10_19() -> Timestamp {
    use chrono::TimeZone;
    Timestamp(
        chrono::Local
            .with_ymd_and_hms(2026, 10, 19, 12, 0, 0)
            .unwrap()
            .timestamp_millis(),
    )
}

pub type LoadFn = Box<dyn Fn(&LoadCatalogOptions) -> Result<CatalogLoad, CatalogUnavailable>>;

pub struct CliOptions {
    pub cwd: Option<PathBuf>,
    pub env: HashMap<String, String>,
    pub is_tty: bool,
    pub stderr_is_tty: bool,
    pub now: Timestamp,
    /// `None`: the default stub (fixture catalog, fetchedAt 2026-10-19). `Some(None)`: the real loader.
    pub load_catalog: Option<Option<LoadFn>>,
}

impl Default for CliOptions {
    fn default() -> Self {
        CliOptions {
            cwd: None,
            env: HashMap::new(),
            is_tty: false,
            stderr_is_tty: false,
            now: local_noon_2026_10_19(),
            load_catalog: None,
        }
    }
}

pub struct CliRun {
    pub code: i32,
    pub out: String,
    pub err: String,
}

pub fn stub_load() -> LoadFn {
    Box::new(|_o| {
        Ok(CatalogLoad {
            raw: fixture_catalog(),
            fetched_at: "2026-10-19T00:00:00.000Z".into(),
            stale: false,
            warning: None,
        })
    })
}

pub fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

pub fn cli_with(argv: &[&str], opts: CliOptions) -> CliRun {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let now = opts.now;
    let clock = move || now;
    let load = match opts.load_catalog {
        None => Some(stub_load()),
        Some(l) => l,
    };
    let code = {
        let mut io = CliIo {
            stdout: &mut out,
            stderr: &mut err,
            is_tty: opts.is_tty,
            stderr_is_tty: opts.stderr_is_tty,
            env: opts.env,
            cwd: opts.cwd.unwrap_or_else(repo_root),
            now: &clock,
        };
        let deps = CliDeps {
            load_catalog: load.as_deref(),
        };
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        run_cli(&argv, &mut io, &deps)
    };
    CliRun {
        code,
        out: String::from_utf8(out).unwrap(),
        err: String::from_utf8(err).unwrap(),
    }
}

pub fn cli(argv: &[&str]) -> CliRun {
    cli_with(argv, CliOptions::default())
}

fn pos(line: u32) -> Range {
    Range {
        start: Position { line, character: 0 },
        end: Position { line, character: 2 },
    }
}

/// `mk(file, line, partial)` from the TS tests: an orange `versionfile` item with context `test`.
pub fn mk(file: &str, line: u32) -> InventoryItem {
    InventoryItem {
        id: format!("{file}:{line}"),
        detector: "test".into(),
        ecosystem: Ecosystem::Runtime,
        name: "x".into(),
        raw_version: "1".into(),
        version: None,
        source: Source::Versionfile,
        context: "test".into(),
        file: file.into(),
        range: pos(line),
        anchor_file: file.into(),
        anchor_range: pos(line),
        product: None,
        product_label: None,
        message: "m".into(),
        link: None,
        matched: Some(Matched {
            tier: Tier::Orange,
            // The raw version, so table rows read the same as for an unmatched item.
            cycle: "1".into(),
            release_date: "2020-01-01".into(),
            latest_patch: None,
            kind: None,
            date: None,
            days_until: None,
            latest: None,
        }),
        ignored_by: None,
    }
}

/// The item's matched release (every `mk` item has one until `item` makes it unknown).
pub fn release(i: &mut InventoryItem) -> &mut Matched {
    i.matched.as_mut().expect("a matched item")
}

fn item(
    file: &str,
    line: u32,
    tier: Tier,
    product: Option<&str>,
    cycle: Option<&str>,
    message: &str,
) -> InventoryItem {
    let mut i = mk(file, line);
    if tier == Tier::Unknown {
        i.matched = None;
    } else {
        let r = release(&mut i);
        r.tier = tier;
        if let Some(c) = cycle {
            r.cycle = c.into();
        }
    }
    i.product = product.map(String::from);
    i.message = message.into();
    i
}

/// `sampleResult` from `helpers.ts`.
pub fn sample_result() -> ScanResult {
    let mut legacy = item(
        "legacy/.nvmrc",
        0,
        Tier::Red,
        Some("nodejs"),
        Some("12"),
        "nodejs 12 reached end of life on 2022-04-30 (legacy/.nvmrc).",
    );
    legacy.ignored_by = Some(IgnoredBy::Config {
        index: 0,
        line: 0,
        has_reason: false,
    });
    let mut tools = item(
        "tools.txt",
        0,
        Tier::Unknown,
        None,
        None,
        "frobnicate is not tracked by endoflife.date (tools.txt).",
    );
    tools.name = "frobnicate".into();
    tools.raw_version = "9".into();
    ScanResult {
        items: vec![
            item(".nvmrc", 0, Tier::Red, Some("nodejs"), Some("16"), "nodejs 16 reached end of life on 2023-09-11 (.nvmrc)."),
            item(".python-version", 0, Tier::Orange, Some("python"), Some("3.13"), "python 3.13 active support ended on 2027-10-01; security fixes only until 2029-10-31 (.python-version)."),
            item("docker-compose.yml", 2, Tier::Yellow, Some("postgresql"), Some("14"), "postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker image)."),
            legacy,
            tools,
        ],
        errors: vec![],
    }
}

/// A temp cache dir seeded with the fixture catalog, as the (now removed) TS golden capture script did.
pub fn seeded_cache(fetched_at: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::copy(
        fixtures().join("catalog.json"),
        dir.path().join("catalog.json"),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("meta.json"),
        format!(r#"{{"etag":null,"fetchedAt":"{fetched_at}","schemaVersion":"1.2.1","apiBaseUrl":"https://endoflife.date/api/v1"}}"#),
    )
    .unwrap();
    dir
}
