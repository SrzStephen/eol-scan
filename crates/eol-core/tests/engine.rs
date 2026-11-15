//! Ports of `engine/scan.test.ts` and `engine/inline-ignore.test.ts`, plus engine-level guarantees
//! (error isolation, unreadable/binary/huge files, positions passing through unchanged) and a
//! byte-for-byte comparison against the TS CLI's JSON golden outputs.

mod common;

use std::path::Path;

use common::fixture_catalog;
use eol_core::catalog::Catalog;
use eol_core::config::{default_config, parse_config, Config};
use eol_core::detectors::{
    all_detectors, matches_path, DetectContext, DetectError, DetectResult, Detector, Finding,
    NoContext, SourceFile,
};
use eol_core::engine::{
    collect_files, has_inline_ignore, scan, scan_with, IgnoredBy, InventoryItem, Registry,
    ScanError, ScanOptions, ScanResult, MAX_FILE_BYTES,
};
use eol_core::host::MemoryHost;
use eol_core::types::{Ecosystem, Position, Range, Source, Tier};
use serde::Serialize;

const T: &str = "2026-10-19";
const REPOS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/repos");

fn pos(line: u32) -> Range {
    Range {
        start: Position { line, character: 0 },
        end: Position { line, character: 1 },
    }
}

fn add_dir(host: &mut MemoryHost, disk: &Path, virt: &str) {
    for e in std::fs::read_dir(disk).unwrap() {
        let p = e.unwrap().path();
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        let v = format!("{virt}/{name}");
        if p.is_dir() {
            add_dir(host, &p, &v);
        } else {
            host.add_file(&v, &std::fs::read_to_string(&p).unwrap());
        }
    }
}

/// An in-memory host holding every fixture repo under `/repos/<name>`.
fn repos_host() -> MemoryHost {
    let mut h = MemoryHost::new();
    add_dir(&mut h, Path::new(REPOS), "/repos");
    h
}

fn repo(n: &str) -> String {
    format!("/repos/{n}")
}

fn opts<'a>(root: &str, config: Config, catalog: &'a Catalog) -> ScanOptions<'a> {
    ScanOptions {
        root: root.into(),
        files: None,
        config,
        catalog,
        today: T.into(),
    }
}

// --- fake detectors (TS `fakeDetectors`) ---

struct Fake {
    id: &'static str,
    globs: Vec<&'static str>,
    rows: Vec<Finding>,
    fail: Option<&'static str>,
}

impl Detector for Fake {
    fn id(&self) -> &str {
        self.id
    }
    fn globs(&self) -> &[&str] {
        &self.globs
    }
    fn examples(&self) -> &[&str] {
        &self.globs
    }
    fn detect(&self, f: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        if let Some(m) = self.fail {
            return Err(DetectError { message: m.into() });
        }
        Ok(self
            .rows
            .iter()
            .filter(|r| r.file == f.path)
            .cloned()
            .collect())
    }
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_string().into_boxed_str())
}

#[derive(Default, Clone)]
struct Row {
    file: &'static str,
    product: Option<&'static str>,
    version: Option<&'static str>,
    source: Option<Source>,
    ecosystem: Option<Ecosystem>,
    name: Option<&'static str>,
    range: Option<Range>,
    optional: bool,
}

fn finding(r: &Row) -> Finding {
    let mut f = Finding::new(
        "fake",
        r.ecosystem.unwrap_or(Ecosystem::Runtime),
        r.name.or(r.product).unwrap_or("n"),
        r.version.unwrap_or(""),
        r.source.unwrap_or(Source::Versionfile),
        r.file,
        r.range.unwrap_or(pos(0)),
        "ctx",
    );
    f.product = r.product.map(String::from);
    f.version = r.version.map(String::from);
    f.optional = r.optional;
    f
}

fn fake(rows: &[Row]) -> (MemoryHost, Registry) {
    let mut host = MemoryHost::new();
    for r in rows {
        host.add_file(&format!("/fake/{}", r.file), "x\n");
    }
    let d = Fake {
        id: "fake",
        globs: rows.iter().map(|r| leak(r.file)).collect(),
        rows: rows.iter().map(finding).collect(),
        fail: None,
    };
    (host, Registry::new(vec![Box::new(d)]))
}

fn run(rows: &[Row]) -> ScanResult {
    let cat = fixture_catalog();
    let (host, reg) = fake(rows);
    scan_with(&host, &opts("/fake", default_config(), &cat), &reg)
}

fn row(file: &'static str, product: &'static str, version: &'static str, source: Source) -> Row {
    Row {
        file,
        product: Some(product),
        version: Some(version),
        source: Some(source),
        ..Row::default()
    }
}

fn files(r: &ScanResult) -> Vec<&str> {
    r.items.iter().map(|i| i.file.as_str()).collect()
}

fn err(file: &str, message: &str) -> ScanError {
    ScanError {
        file: file.into(),
        message: message.into(),
    }
}

// --- scan.test.ts ---

#[test]
fn end_to_end_on_a_fixture_repo() {
    let cat = fixture_catalog();
    let r = scan(&repos_host(), &opts(&repo("basic"), default_config(), &cat));
    let got: Vec<_> = r
        .items
        .iter()
        .map(|i| {
            (
                i.file.as_str(),
                i.product.as_deref(),
                i.cycle.as_deref(),
                i.tier,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (".nvmrc", Some("nodejs"), Some("16"), Tier::Red),
            (
                ".python-version",
                Some("python"),
                Some("3.13"),
                Tier::Orange
            )
        ]
    );
    assert_eq!(
        r.items[0].link.as_deref(),
        Some("https://endoflife.date/nodejs")
    );
    assert_eq!(r.items[0].latest_patch.as_deref(), Some("16.20.2"));
    assert_eq!(r.items[0].id, ".nvmrc:0:nodejs:16");
    assert!(r.errors.is_empty());
}

#[test]
fn precedence_version_file_beats_range_in_the_same_directory() {
    let r = run(&[
        row("package.json", "nodejs", "14.0.0", Source::Range),
        row(".nvmrc", "nodejs", "22", Source::Versionfile),
    ]);
    assert_eq!(files(&r), [".nvmrc"]);
}

#[test]
fn precedence_lock_beats_versionfile_image_findings_always_kept() {
    let r = run(&[
        row("a.lock", "nodejs", "20.1.0", Source::Lock),
        row(".nvmrc", "nodejs", "22", Source::Versionfile),
        row("Dockerfile", "nodejs", "18", Source::Image),
    ]);
    assert_eq!(files(&r), ["Dockerfile", "a.lock"]);
}

#[test]
fn precedence_is_per_directory() {
    let r = run(&[
        row(".nvmrc", "nodejs", "22", Source::Versionfile),
        row(
            "packages/api/package.json",
            "nodejs",
            "16.0.0",
            Source::Range,
        ),
    ]);
    let got: Vec<_> = r.items.iter().map(|i| (i.file.as_str(), i.tier)).collect();
    assert_eq!(
        got,
        [
            (".nvmrc", Tier::Orange),
            ("packages/api/package.json", Tier::Red)
        ]
    );
}

#[test]
fn optional_findings_for_untracked_products_are_dropped_non_optional_become_unknown() {
    let r = run(&[
        Row {
            file: "package-lock.json",
            ecosystem: Some(Ecosystem::Npm),
            name: Some("left-pad"),
            version: Some("1.3.0"),
            source: Some(Source::Lock),
            optional: true,
            ..Row::default()
        },
        Row {
            file: "Dockerfile",
            ecosystem: Some(Ecosystem::Docker),
            name: Some("myco/app"),
            version: Some("1.0"),
            source: Some(Source::Image),
            ..Row::default()
        },
    ]);
    let got: Vec<_> = r.items.iter().map(|i| (i.name.as_str(), i.tier)).collect();
    assert_eq!(got, [("myco/app", Tier::Unknown)]);
    assert_eq!(
        r.items[0].message,
        "myco/app is not tracked by endoflife.date (ctx)."
    );
}

#[test]
fn known_product_with_unmatched_version_is_unknown_with_the_could_not_match_message() {
    let r = run(&[Row {
        file: ".nvmrc",
        product: Some("nodejs"),
        version: Some("999"),
        ..Row::default()
    }]);
    assert_eq!(r.items[0].tier, Tier::Unknown);
    assert_eq!(
        r.items[0].message,
        "Could not match nodejs 999 to an endoflife.date release (ctx)."
    );
}

fn boom(globs: &[&'static str], message: &'static str) -> Box<dyn Detector> {
    Box::new(Fake {
        id: "boom",
        globs: globs.to_vec(),
        rows: vec![],
        fail: Some(message),
    })
}

#[test]
fn detector_failure_is_isolated() {
    let cat = fixture_catalog();
    let mut ds = all_detectors();
    ds.push(boom(&["**/bad.yml"], "bad yaml at 3:1"));
    let r = scan_with(
        &repos_host(),
        &opts(&repo("mixed"), default_config(), &cat),
        &Registry::new(ds),
    );
    assert_eq!(r.errors, [err("bad.yml", "bad yaml at 3:1")]);
    assert!(!r.items.is_empty());
}

#[test]
fn config_ignore_marks_item_keeps_it_in_inventory() {
    let config = parse_config(
        "[[ignore]]\nproduct = \"nodejs\"\ncycle = \"16\"\nreason = \"x\"\nuntil = 2027-01-01\n",
    )
    .unwrap()
    .config;
    let cat = fixture_catalog();
    let r = scan(&repos_host(), &opts(&repo("basic"), config, &cat));
    assert_eq!(
        r.items[0].ignored_by,
        Some(IgnoredBy::Config {
            index: 0,
            line: 0,
            has_reason: true
        })
    );
    assert_eq!(r.items[1].ignored_by, None);
}

#[test]
fn inline_ignore_marks_item() {
    let cat = fixture_catalog();
    let (mut host, reg) = fake(&[Row {
        file: ".nvmrc",
        product: Some("nodejs"),
        version: Some("16"),
        ..Row::default()
    }]);
    host.add_file("/fake/.nvmrc", "16 # eol-ignore\n");
    let r = scan_with(&host, &opts("/fake", default_config(), &cat), &reg);
    assert_eq!(r.items[0].ignored_by, Some(IgnoredBy::Inline));
}

fn with_files<'a>(root: &str, files: &[&str], cat: &'a Catalog) -> ScanOptions<'a> {
    ScanOptions {
        files: Some(files.iter().map(|s| s.to_string()).collect()),
        ..opts(root, default_config(), cat)
    }
}

#[test]
fn files_option_restricts_scan_and_skips_files_no_detector_handles() {
    let cat = fixture_catalog();
    let r = scan(
        &repos_host(),
        &with_files(&repo("basic"), &[".nvmrc", "README.md"], &cat),
    );
    assert_eq!(files(&r), [".nvmrc"]);
}

#[test]
fn files_option_absolute_path_inside_root_is_found() {
    let cat = fixture_catalog();
    let abs = format!("{}/.nvmrc", repo("basic"));
    let r = scan(&repos_host(), &with_files(&repo("basic"), &[&abs], &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    assert!(r.errors.is_empty());
}

#[test]
fn files_option_dotdot_path_resolving_inside_root_is_found() {
    let cat = fixture_catalog();
    let r = scan(
        &repos_host(),
        &with_files(&repo("basic"), &["node_modules/../.nvmrc"], &cat),
    );
    assert_eq!(files(&r), [".nvmrc"]);
}

#[test]
fn files_option_path_outside_root_yields_a_scan_error_and_no_finding() {
    let cat = fixture_catalog();
    let outside = format!("{}/.nvmrc", repo("mixed"));
    let r = scan(
        &repos_host(),
        &with_files(&repo("basic"), &[&outside, "../mixed/.nvmrc"], &cat),
    );
    assert!(r.items.is_empty());
    assert_eq!(
        r.errors,
        [
            err(&outside, "Path is outside the scan root"),
            err("../mixed/.nvmrc", "Path is outside the scan root")
        ]
    );
}

#[test]
fn exclude_globs_from_config_apply() {
    let cat = fixture_catalog();
    let config = parse_config("exclude = [\"skip/**\"]\n").unwrap().config;
    let r = scan(&repos_host(), &opts(&repo("excl"), config, &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    let all = scan(&repos_host(), &opts(&repo("excl"), default_config(), &cat));
    assert_eq!(files(&all), [".nvmrc", "skip/.nvmrc"]);
}

#[test]
fn default_excludes_apply_to_explicit_files_too() {
    let reg = Registry::new(all_detectors());
    let mut errors = vec![];
    let c = collect_files(
        &repos_host(),
        &repo("basic"),
        &reg,
        &default_config(),
        Some(&["node_modules/x/.nvmrc".to_string(), ".nvmrc".to_string()]),
        &mut errors,
    );
    let paths: Vec<_> = c.iter().map(|x| x.path.as_str()).collect();
    assert_eq!(paths, [".nvmrc"]);
    assert!(errors.is_empty());
}

#[test]
fn default_excludes_apply_when_listing() {
    // fixtures/repos/basic/node_modules/x/.nvmrc exists but is excluded.
    let reg = Registry::new(all_detectors());
    let mut errors = vec![];
    let c = collect_files(
        &repos_host(),
        &repo("basic"),
        &reg,
        &default_config(),
        None,
        &mut errors,
    );
    let paths: Vec<_> = c.iter().map(|x| x.path.as_str()).collect();
    assert_eq!(paths, [".nvmrc", ".python-version"]);
}

#[test]
fn items_sorted_by_anchor_file_then_line() {
    let r = run(&[
        Row {
            range: Some(pos(5)),
            ..row("b/x", "nodejs", "16", Source::Image)
        },
        Row {
            range: Some(pos(9)),
            ..row("a/y", "nodejs", "18", Source::Image)
        },
        Row {
            range: Some(pos(2)),
            ..row("a/y", "python", "3.13", Source::Image)
        },
    ]);
    let got: Vec<_> = r
        .items
        .iter()
        .map(|i| (i.file.as_str(), i.range.start.line))
        .collect();
    assert_eq!(got, [("a/y", 2), ("a/y", 9), ("b/x", 5)]);
}

#[test]
fn anchor_defaults_to_file_and_range() {
    let r = run(&[Row {
        range: Some(pos(3)),
        ..row(".nvmrc", "nodejs", "16", Source::Versionfile)
    }]);
    assert_eq!(r.items[0].anchor_file, ".nvmrc");
    assert_eq!(r.items[0].anchor_range, pos(3));
}

// --- engine guarantees beyond scan.test.ts ---

#[test]
fn malformed_files_yield_scan_errors_and_other_files_still_scan() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/r/.nvmrc", "16\n");
    host.add_file("/r/docker-compose.yml", "services: [\n");
    host.add_file("/r/pom.xml", "<project><parent>");
    host.add_file("/r/.devcontainer/devcontainer.json", "{ \"image\": ");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    let errs: Vec<_> = r.errors.iter().map(|e| e.file.as_str()).collect();
    assert_eq!(
        errs,
        [
            ".devcontainer/devcontainer.json",
            "docker-compose.yml",
            "pom.xml"
        ]
    );
    assert!(r.errors.iter().all(|e| !e.message.is_empty()));
}

#[test]
fn a_failing_detector_does_not_stop_other_detectors_on_the_same_file() {
    let cat = fixture_catalog();
    let mut ds = all_detectors();
    ds.insert(0, boom(&["**/.nvmrc"], "nope"));
    let mut host = MemoryHost::new();
    host.add_file("/r/.nvmrc", "16\n");
    let r = scan_with(
        &host,
        &opts("/r", default_config(), &cat),
        &Registry::new(ds),
    );
    assert_eq!(r.errors, [err(".nvmrc", "nope")]);
    assert_eq!(files(&r), [".nvmrc"]);
}

#[test]
fn unreadable_file_yields_could_not_read_file() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_unreadable("/r/.nvmrc");
    host.add_file("/r/.python-version", "3.13\n");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert_eq!(r.errors, [err(".nvmrc", "Could not read file")]);
    assert_eq!(files(&r), [".python-version"]);
}

#[test]
fn binary_files_are_skipped_silently() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/r/.nvmrc", "16\0\u{1}\u{2}");
    host.add_file("/r/.python-version", "3.13\n");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert!(r.errors.is_empty());
    assert_eq!(files(&r), [".python-version"]);
}

#[test]
fn empty_files_reach_detectors_and_yield_nothing() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/r/.nvmrc", "");
    host.add_file("/r/package.json", "");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert!(r.items.is_empty());
}

#[test]
fn huge_files_yield_a_scan_error() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    let mut big = String::from("16\n");
    big.push_str(&" ".repeat(MAX_FILE_BYTES));
    host.add_file("/r/.nvmrc", &big);
    host.add_file("/r/.python-version", "3.13\n");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert_eq!(
        r.errors,
        [err(".nvmrc", "File is too large to scan (over 50 MiB)")]
    );
    assert_eq!(files(&r), [".python-version"]);
}

/// A host that refuses an over-cap file before reading it (the WASM and native hosts stat first)
/// reports `EFBIG`; the engine gives the same scan error as for a huge text.
#[test]
fn host_efbig_is_the_too_large_scan_error() {
    use eol_core::host::{Headers, Host, HostError, Response, Timestamp};
    struct Efbig(MemoryHost);
    impl Host for Efbig {
        fn fetch(&self, u: &str, h: &Headers) -> eol_core::host::Result<Response> {
            self.0.fetch(u, h)
        }
        fn read_file(&self, path: &str) -> eol_core::host::Result<String> {
            if path.ends_with(".nvmrc") {
                return Err(HostError::Io(format!(
                    "EFBIG: file too large, open '{path}'"
                )));
            }
            self.0.read_file(path)
        }
        fn list_files(&self, globs: &[String]) -> eol_core::host::Result<Vec<String>> {
            self.0.list_files(globs)
        }
        fn now(&self) -> Timestamp {
            self.0.now()
        }
    }
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/r/.nvmrc", "16\n");
    host.add_file("/r/.python-version", "3.13\n");
    let r = scan(&Efbig(host), &opts("/r", default_config(), &cat));
    assert_eq!(
        r.errors,
        [err(".nvmrc", "File is too large to scan (over 50 MiB)")]
    );
    assert_eq!(files(&r), [".python-version"]);
}

#[test]
fn file_at_the_size_cap_is_scanned() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    let mut big = String::from("16\n");
    big.push_str(&" ".repeat(MAX_FILE_BYTES - 3));
    host.add_file("/r/.nvmrc", &big);
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert!(r.errors.is_empty());
    assert_eq!(files(&r), [".nvmrc"]);
}

/// Findings straight from the detectors for one file (no engine).
fn direct(path: &str, text: &str) -> Vec<Finding> {
    let file = SourceFile {
        path: path.into(),
        text: text.into(),
    };
    all_detectors()
        .iter()
        .filter(|d| matches_path(d.as_ref(), path))
        .flat_map(|d| d.detect(&file, &NoContext).unwrap())
        .collect()
}

#[test]
fn non_ascii_and_crlf_positions_pass_through_the_engine_unchanged() {
    let cat = fixture_catalog();
    let text = "# héllo wörld 😀\r\nFROM  node:16 AS b # ü😀\r\n\r\nFROM python:3.8 # eol-ignore\r\n# eol-ignore\r\nFROM ruby:2.7\r\n";
    let mut host = MemoryHost::new();
    host.add_file("/r/Dockerfile", text);
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert!(r.errors.is_empty());
    let d = direct("Dockerfile", text);
    assert_eq!(d.len(), 3);
    assert_eq!(r.items.len(), 3);
    for (item, f) in r.items.iter().zip(&d) {
        assert_eq!(item.range, f.range, "{}", item.name);
        assert_eq!(item.anchor_range, f.range);
    }
    let ignored: Vec<_> = r.items.iter().map(|i| i.ignored_by.clone()).collect();
    assert_eq!(
        ignored,
        [None, Some(IgnoredBy::Inline), Some(IgnoredBy::Inline)]
    );
}

#[test]
fn lockfile_findings_are_anchored_at_the_manifest_and_inline_ignore_reads_the_anchor() {
    let cat = fixture_catalog();
    let mut host = repos_host();
    let r = scan(&host, &opts(&repo("js-lock"), default_config(), &cat));
    let angular = r.items.iter().find(|i| i.name == "@angular/core").unwrap();
    assert_eq!(angular.file, "package-lock.json");
    assert_eq!(angular.anchor_file, "package.json");
    assert_eq!(angular.ignored_by, None);
    let manifest = std::fs::read_to_string(format!("{REPOS}/js-lock/package.json")).unwrap();
    let line = angular.anchor_range.start.line as usize;
    let patched: Vec<String> = manifest
        .lines()
        .enumerate()
        .map(|(i, l)| {
            if i == line {
                format!("{l} // eol-ignore")
            } else {
                l.to_string()
            }
        })
        .collect();
    host.add_file("/repos/js-lock/package.json", &patched.join("\n"));
    let r = scan(&host, &opts(&repo("js-lock"), default_config(), &cat));
    let angular = r.items.iter().find(|i| i.name == "@angular/core").unwrap();
    assert_eq!(angular.ignored_by, Some(IgnoredBy::Inline));
}

#[test]
fn collected_paths_sort_in_utf16_order_like_js() {
    // U+1F600 is a surrogate pair (0xD83D...) and sorts before U+FF61 in JS; byte order says the opposite.
    let rows = [
        row("\u{FF61}/.nvmrc", "nodejs", "16", Source::Image),
        row("\u{1F600}/.nvmrc", "nodejs", "16", Source::Image),
    ];
    let r = run(&rows);
    assert_eq!(files(&r), ["\u{1F600}/.nvmrc", "\u{FF61}/.nvmrc"]);
}

#[test]
fn root_with_glob_metacharacters_is_taken_literally() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/w/[a]{b}*/.nvmrc", "16\n");
    host.add_file("/w/a/.nvmrc", "18\n");
    let r = scan(&host, &opts("/w/[a]{b}*", default_config(), &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    assert_eq!(r.items[0].cycle.as_deref(), Some("16"));
}

#[test]
fn relative_and_dot_roots() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file(".nvmrc", "16\n");
    host.add_file("sub/.nvmrc", "18\n");
    let r = scan(&host, &opts(".", default_config(), &cat));
    assert_eq!(files(&r), [".nvmrc", "sub/.nvmrc"]);
    let r = scan(&host, &opts("sub", default_config(), &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    let r = scan(&host, &with_files("sub", &["../.nvmrc", "./.nvmrc"], &cat));
    assert_eq!(files(&r), [".nvmrc"]);
    assert_eq!(
        r.errors,
        [err("../.nvmrc", "Path is outside the scan root")]
    );
}

#[test]
fn config_include_extends_yaml_images() {
    let cat = fixture_catalog();
    let mut host = MemoryHost::new();
    host.add_file("/r/ops/app.yaml", "image: node:16\n");
    let r = scan(&host, &opts("/r", default_config(), &cat));
    assert!(r.items.is_empty());
    let config = parse_config("include = [\"./ops/*.yaml\"]\n")
        .unwrap()
        .config;
    let r = scan(&host, &opts("/r", config, &cat));
    assert_eq!(files(&r), ["ops/app.yaml"]);
    assert_eq!(r.items[0].detector, "yaml-images");
}

// --- serde shape ---

#[test]
fn unknown_item_serialises_with_ts_key_order() {
    let r = run(&[Row {
        file: ".nvmrc",
        product: Some("nodejs"),
        version: Some("999"),
        ..Row::default()
    }]);
    let json = serde_json::to_string(&r.items[0]).unwrap();
    assert_eq!(
        json,
        r#"{"id":".nvmrc:0:nodejs:999","detector":"fake","ecosystem":"runtime","name":"nodejs","rawVersion":"999","source":"versionfile","context":"ctx","file":".nvmrc","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"anchorFile":".nvmrc","anchorRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"version":"999","tier":"unknown","product":"nodejs","productLabel":"Node.js","link":"https://endoflife.date/nodejs","message":"Could not match nodejs 999 to an endoflife.date release (ctx)."}"#
    );
    let back: InventoryItem = serde_json::from_str(&json).unwrap();
    assert_eq!(back, r.items[0]);
}

#[test]
fn untracked_item_omits_product_fields_and_ignored_by_comes_last() {
    let cat = fixture_catalog();
    let (mut host, reg) = fake(&[Row {
        file: "Dockerfile",
        ecosystem: Some(Ecosystem::Docker),
        name: Some("myco/app"),
        source: Some(Source::Image),
        ..Row::default()
    }]);
    host.add_file("/fake/Dockerfile", "FROM myco/app # eol-ignore\n");
    let r = scan_with(&host, &opts("/fake", default_config(), &cat), &reg);
    let json = serde_json::to_string(&r.items[0]).unwrap();
    assert_eq!(
        json,
        r#"{"id":"Dockerfile:0:myco/app:","detector":"fake","ecosystem":"docker","name":"myco/app","rawVersion":"","source":"image","context":"ctx","file":"Dockerfile","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"anchorFile":"Dockerfile","anchorRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"tier":"unknown","message":"myco/app is not tracked by endoflife.date (ctx).","ignoredBy":{"kind":"inline"}}"#
    );
}

#[test]
fn config_ignored_by_serialises_like_ts() {
    let config = parse_config("[[ignore]]\nproduct = \"nodejs\"\n")
        .unwrap()
        .config;
    let cat = fixture_catalog();
    let r = scan(&repos_host(), &opts(&repo("basic"), config, &cat));
    let v = serde_json::to_value(&r.items[0]).unwrap();
    assert_eq!(
        v["ignoredBy"],
        serde_json::json!({"kind":"config","index":0,"line":0,"hasReason":false})
    );
    let e = serde_json::to_string(&err("a", "b")).unwrap();
    assert_eq!(e, r#"{"file":"a","message":"b"}"#);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    fetched_at: &'static str,
    stale: bool,
}

#[derive(Serialize)]
struct JsonDoc<'a> {
    version: u32,
    catalog: Meta,
    items: Vec<&'a InventoryItem>,
    errors: &'a [ScanError],
}

/// `golden/<repo>.json` was produced by the TS CLI (`--today 2026-01-01`, offline, fixture catalog);
/// the CLI drops `unknown` items unless `unrecognised = "hint"`.
#[test]
fn matches_ts_cli_json_golden_byte_for_byte() {
    let cat = fixture_catalog();
    let host = repos_host();
    let golden_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../golden");
    for name in ["basic", "excl", "js-lock", "mixed", "orange-only"] {
        let o = ScanOptions {
            today: "2026-01-01".into(),
            ..opts(&repo(name), default_config(), &cat)
        };
        let r = scan(&host, &o);
        let doc = JsonDoc {
            version: 1,
            catalog: Meta {
                fetched_at: "2026-01-01T00:00:00.000Z",
                stale: false,
            },
            items: r.items.iter().filter(|i| i.tier != Tier::Unknown).collect(),
            errors: &r.errors,
        };
        let ours = format!("{}\n", serde_json::to_string_pretty(&doc).unwrap());
        let golden = std::fs::read_to_string(format!("{golden_dir}/{name}.json")).unwrap();
        assert_eq!(ours, golden, "{name}");
    }
}

// --- inline-ignore.test.ts ---

#[test]
fn has_inline_ignore_table() {
    let cases: &[(&str, u32, bool)] = &[
        ("FROM python:3.8 # eol-ignore", 0, true),
        ("# eol-ignore\nFROM python:3.8", 1, true),
        ("// eol-ignore\n\"node\": \">=16\"", 1, true),
        (
            "<!-- eol-ignore -->\n<TargetFramework>net6.0</TargetFramework>",
            1,
            true,
        ),
        ("FROM python:3.8", 0, false),
        ("# eol-ignore\n\nFROM x", 2, false),
        ("  # eol-ignore\npython 3.6", 1, true),
        ("nodejs 14 # eol-ignore\npython 3.6", 1, false),
        ("nodejs 14 # eol-ignore\npython 3.6", 0, true),
        ("FROM node:14 // eol-ignore\nFROM python:3.6", 1, false),
    ];
    for &(text, line, out) in cases {
        assert_eq!(has_inline_ignore(text, line), out, "{text:?} {line}");
    }
}

#[test]
fn has_inline_ignore_js_regex_edges() {
    // CRLF: the line split strips `\r`.
    assert!(has_inline_ignore("# eol-ignore\r\nFROM x", 1));
    // Other comment leaders.
    assert!(has_inline_ignore("x /* eol-ignore */", 0));
    assert!(has_inline_ignore("x ; eol-ignore", 0));
    assert!(has_inline_ignore("x -- eol-ignore", 0));
    // `\b` is an ASCII word boundary: a non-ASCII letter after the marker still ends the word.
    assert!(has_inline_ignore("x # eol-ignoreé", 0));
    assert!(!has_inline_ignore("x # eol-ignored", 0));
    // JS `\s` includes U+FEFF and excludes U+0085.
    assert!(has_inline_ignore("x #\u{FEFF}eol-ignore", 0));
    assert!(!has_inline_ignore("x #\u{85}eol-ignore", 0));
    // Line past the end.
    assert!(!has_inline_ignore("# eol-ignore", 5));
    assert!(has_inline_ignore("# eol-ignore\n", 1));
}
