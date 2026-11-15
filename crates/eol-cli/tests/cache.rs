//! Port of `packages/core/test/cache.test.ts`.

use std::cell::RefCell;
use std::path::Path;

use eol_cli::cache::{
    default_cache_dir, load_catalog, CatalogLoad, CatalogUnavailableError, LoadCatalogOptions,
};
use eol_core::host::{Headers, HostError, Response, Timestamp};
use eol_core::net_error::NetError;
use serde_json::Value;

const BASE: &str = "https://endoflife.date/api/v1";
const T0: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00Z
const HOUR: i64 = 3_600_000;

fn raw_json(v: &str) -> String {
    format!(
        r#"{{"schema_version":"{v}","generated_at":"2026-01-01T00:00:00Z","total":0,"result":[]}}"#
    )
}

type Calls = RefCell<Vec<(String, Headers)>>;

fn response(status: u16, body: String, headers: &[(&str, &str)]) -> Response {
    Response {
        status,
        headers: headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body,
    }
}

struct Opts {
    ttl: f64,
    base: String,
    now: i64,
    offline: bool,
    refresh: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            ttl: 48.0,
            base: BASE.into(),
            now: T0,
            offline: false,
            refresh: false,
        }
    }
}

/// Run `load_catalog` with `fetch` answering every request with `reply` (recording it in `calls`).
fn load(
    dir: &Path,
    calls: &Calls,
    reply: &dyn Fn() -> eol_core::host::Result<Response>,
    o: Opts,
) -> Result<CatalogLoad, CatalogUnavailableError> {
    load_with_dir(Some(dir), calls, reply, o)
}

fn load_with_dir(
    dir: Option<&Path>,
    calls: &Calls,
    reply: &dyn Fn() -> eol_core::host::Result<Response>,
    o: Opts,
) -> Result<CatalogLoad, CatalogUnavailableError> {
    let fetch = |url: &str, h: &Headers| {
        calls.borrow_mut().push((url.to_string(), h.clone()));
        reply()
    };
    let now = || Timestamp(o.now);
    load_catalog(&LoadCatalogOptions {
        dir: dir.map(Path::to_path_buf),
        ttl_hours: o.ttl,
        api_base_url: o.base.clone(),
        fetch: &fetch,
        now: &now,
        offline: o.offline,
        refresh: o.refresh,
    })
}

fn ok200() -> eol_core::host::Result<Response> {
    Ok(response(200, raw_json("1.2.1"), &[("ETag", "\"e1\"")]))
}

fn failing() -> eol_core::host::Result<Response> {
    Err(HostError::Net(NetError {
        message: "boom".into(),
        ..NetError::default()
    }))
}

fn meta(dir: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(dir.join("meta.json")).unwrap()).unwrap()
}

fn header<'a>(h: &'a Headers, name: &str) -> Option<&'a str> {
    h.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

#[test]
fn first_load_fetches_and_writes_catalog_and_meta() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let r = load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    assert!(!r.stale);
    assert_eq!(r.fetched_at, "2026-01-01T00:00:00.000Z");
    let m = meta(d.path());
    assert_eq!(
        (
            m["etag"].as_str(),
            m["apiBaseUrl"].as_str(),
            m["schemaVersion"].as_str()
        ),
        (Some("\"e1\""), Some(BASE), Some("1.2.1"))
    );
    assert_eq!(calls.borrow()[0].0, format!("{BASE}/products/full"));
    let cat: Value =
        serde_json::from_str(&std::fs::read_to_string(d.path().join("catalog.json")).unwrap())
            .unwrap();
    assert!(cat["result"].is_array());
}

#[test]
fn within_ttl_does_not_hit_the_network() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let r = load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            now: T0 + 47 * HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(calls.borrow().len(), 1);
    assert!(!r.stale);
}

#[test]
fn ttl_honours_cache_ttl_hours() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            ttl: 1.0,
            now: T0 + 2 * HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(calls.borrow().len(), 2);
}

#[test]
fn after_ttl_sends_if_none_match_and_304_refreshes_fetched_at() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let t1 = T0 + 49 * HOUR;
    let r = load(
        d.path(),
        &calls,
        &|| Ok(response(304, String::new(), &[])),
        Opts {
            now: t1,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(
        header(&calls.borrow()[1].1, "If-None-Match"),
        Some("\"e1\"")
    );
    assert_eq!(r.fetched_at, "2026-01-03T01:00:00.000Z");
    assert_eq!(r.raw.schema_version, "1.2.1");
    assert_eq!(meta(d.path())["fetchedAt"], "2026-01-03T01:00:00.000Z");
    assert_eq!(meta(d.path())["etag"], "\"e1\"");
}

#[test]
fn refresh_bypasses_ttl() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            refresh: true,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(calls.borrow().len(), 2);
}

#[test]
fn stale_if_error() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let r = load(
        d.path(),
        &calls,
        &failing,
        Opts {
            now: T0 + 5 * 24 * HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert!(r.stale);
    assert_eq!(
        r.warning.as_deref(),
        Some("endoflife.date data is 5 days old (refresh failed: boom)")
    );
    assert_eq!(r.fetched_at, "2026-01-01T00:00:00.000Z");
}

#[test]
fn stale_if_error_uses_the_certificate_hint() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let cert = || {
        Err(HostError::Net(NetError {
            message: "fetch failed".into(),
            code: None,
            cause_code: Some("UNABLE_TO_GET_ISSUER_CERT_LOCALLY".into()),
        }))
    };
    let r = load(
        d.path(),
        &calls,
        &cert,
        Opts {
            now: T0 + 24 * HOUR,
            refresh: true,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(
        r.warning.as_deref(),
        Some("endoflife.date data is 1 day old (refresh failed: UNABLE_TO_GET_ISSUER_CERT_LOCALLY: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR.)")
    );
}

#[test]
fn non_200_with_cache_is_stale_if_error() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let r = load(
        d.path(),
        &calls,
        &|| Ok(response(503, raw_json("1.2.1"), &[])),
        Opts {
            now: T0 + 3 * 24 * HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert!(r.warning.unwrap().contains("refresh failed: HTTP 503"));
}

#[test]
fn no_cache_and_failure_is_unavailable() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let e = load(d.path(), &calls, &failing, Opts::default()).unwrap_err();
    assert_eq!(e.0, "Could not load endoflife.date data: boom");
    let e = load(
        d.path(),
        &calls,
        &|| Ok(response(500, raw_json("1.2.1"), &[])),
        Opts::default(),
    )
    .unwrap_err();
    assert_eq!(e.0, "Could not load endoflife.date data: HTTP 500");
}

#[test]
fn without_a_cache_dir_every_load_fetches_and_nothing_is_written() {
    let calls = Calls::default();
    let r = load_with_dir(None, &calls, &ok200, Opts::default()).unwrap();
    assert!(!r.stale);
    load_with_dir(None, &calls, &ok200, Opts::default()).unwrap();
    assert_eq!(calls.borrow().len(), 2);
    assert!(calls.borrow().iter().all(|(_, h)| h.is_empty()));
    let e = load_with_dir(None, &calls, &failing, Opts::default()).unwrap_err();
    assert_eq!(e.0, "Could not load endoflife.date data: boom");
    let e = load_with_dir(
        None,
        &calls,
        &ok200,
        Opts {
            offline: true,
            ..Opts::default()
        },
    )
    .unwrap_err();
    assert_eq!(
        e.0,
        "No cached endoflife.date data is available and offline mode is on."
    );
}

#[test]
fn offline_never_fetches_and_without_cache_fails() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let e = load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            offline: true,
            ..Opts::default()
        },
    )
    .unwrap_err();
    assert_eq!(
        e.0,
        "No cached endoflife.date data is available and offline mode is on."
    );
    assert_eq!(calls.borrow().len(), 0);
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    let r = load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            offline: true,
            now: T0 + 5 * 24 * HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!(calls.borrow().len(), 1);
    assert!(r.stale);
    assert_eq!(
        r.warning.as_deref(),
        Some("endoflife.date data is 5 days old (offline mode)")
    );
    let r = load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            offline: true,
            now: T0 + HOUR,
            ..Opts::default()
        },
    )
    .unwrap();
    assert!(!r.stale);
    assert_eq!(r.warning, None);
}

#[test]
fn different_api_base_url_invalidates_cache() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    load(d.path(), &calls, &ok200, Opts::default()).unwrap();
    load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            base: "https://mirror.example/api/v1".into(),
            ..Opts::default()
        },
    )
    .unwrap();
    let c = calls.borrow();
    assert_eq!(c.len(), 2);
    assert_eq!(c[1].0, "https://mirror.example/api/v1/products/full");
    assert_eq!(header(&c[1].1, "If-None-Match"), None);
}

#[test]
fn unknown_schema_major_warns_but_loads() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let r = load(
        d.path(),
        &calls,
        &|| Ok(response(200, raw_json("2.0.0"), &[])),
        Opts::default(),
    )
    .unwrap();
    assert_eq!(
        r.warning.as_deref(),
        Some("Unexpected endoflife.date schema version 2.0.0; results may be incomplete.")
    );
    assert_eq!(meta(d.path())["etag"], Value::Null);
}

#[test]
fn bad_response_shape_is_a_failure() {
    let d = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let e = load(
        d.path(),
        &calls,
        &|| Ok(response(200, "{\"result\":1}".into(), &[])),
        Opts::default(),
    )
    .unwrap_err();
    assert!(
        e.0.starts_with("Could not load endoflife.date data: "),
        "{}",
        e.0
    );
}

#[test]
fn corrupt_cache_is_ignored() {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("meta.json"), "{nope").unwrap();
    let calls = Calls::default();
    let e = load(
        d.path(),
        &calls,
        &ok200,
        Opts {
            offline: true,
            ..Opts::default()
        },
    )
    .unwrap_err();
    assert!(e.0.starts_with("No cached"));
}

#[test]
fn writes_atomically() {
    let d = tempfile::tempdir().unwrap();
    std::thread::scope(|s| {
        for _ in 0..2 {
            s.spawn(|| {
                let calls = Calls::default();
                load(
                    d.path(),
                    &calls,
                    &ok200,
                    Opts {
                        refresh: true,
                        ..Opts::default()
                    },
                )
                .unwrap();
            });
        }
    });
    let text = std::fs::read_to_string(d.path().join("catalog.json")).unwrap();
    assert!(serde_json::from_str::<Value>(&text).is_ok());
    let tmp: Vec<_> = std::fs::read_dir(d.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(tmp.is_empty());
}

#[test]
fn creates_the_cache_dir() {
    let d = tempfile::tempdir().unwrap();
    let nested = d.path().join("a/b");
    let calls = Calls::default();
    load(&nested, &calls, &ok200, Opts::default()).unwrap();
    assert!(nested.join("catalog.json").is_file());
}

#[test]
fn default_cache_dir_per_platform() {
    let e = |pairs: &[(&str, &str)]| {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    };
    assert_eq!(
        default_cache_dir(&e(&[("EOL_SCAN_CACHE_DIR", "/x")]), "linux", "/h"),
        "/x"
    );
    assert_eq!(
        default_cache_dir(&e(&[("XDG_CACHE_HOME", "/xdg")]), "linux", "/h"),
        "/xdg/eol-scan"
    );
    assert_eq!(
        default_cache_dir(&e(&[]), "linux", "/h"),
        "/h/.cache/eol-scan"
    );
    assert_eq!(
        default_cache_dir(&e(&[]), "darwin", "/h"),
        "/h/Library/Caches/eol-scan"
    );
    assert_eq!(
        default_cache_dir(&e(&[("LOCALAPPDATA", "C:\\L")]), "win32", "/h"),
        "C:\\L\\eol-scan"
    );
    assert_eq!(
        default_cache_dir(&e(&[]), "win32", "C:\\h"),
        "C:\\h\\AppData\\Local\\eol-scan"
    );
    assert_eq!(
        default_cache_dir(&e(&[("EOL_SCAN_CACHE_DIR", "")]), "linux", "/h"),
        "/h/.cache/eol-scan"
    );
}
