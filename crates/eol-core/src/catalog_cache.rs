//! The endoflife.date catalog cache policy, without I/O: a fresh cache is served as is, otherwise
//! the catalog is fetched (conditionally, on the cached ETag), and a failed fetch falls back to the
//! cache, marked stale. Offline mode never fetches.
//!
//! A host drives one load in three steps:
//! 1. read [`CATALOG_FILE`] and [`META_FILE`] from its cache directory and pass them to [`start`];
//! 2. on [`Step::Fetch`], request [`PendingFetch::url`] with [`PendingFetch::headers`];
//! 3. hand the outcome to [`PendingFetch::finish`] and write [`Fetched::writes`] to the cache
//!    directory in order, stopping at the first failure. Cache writes are best-effort: a failed
//!    write never changes the result.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::dates::{iso_timestamp, parse_timestamp};
use crate::host::{Headers, Response, Timestamp};
use crate::types::RawCatalogFile;

/// The cached catalog, exactly as the API returned it.
pub const CATALOG_FILE: &str = "catalog.json";
/// [`CATALOG_FILE`]'s ETag, fetch time, schema version and API base URL.
pub const META_FILE: &str = "meta.json";

const KNOWN_SCHEMA_MAJOR: &str = "1";
const HOUR_MS: f64 = 3_600_000.0;
const DAY_MS: i64 = 24 * 3_600_000;

/// What a catalog load is asked for.
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogRequest {
    /// How long a cached catalog counts as fresh (config `cache_ttl_hours`).
    pub ttl_hours: f64,
    /// Config `api_base_url`; a cache written for another base URL is ignored.
    pub api_base_url: String,
    /// Never fetch: serve the cache (stale if expired) or fail.
    pub offline: bool,
    /// Fetch even when the cache is fresh.
    pub refresh: bool,
}

/// A loaded catalog.
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogLoad {
    pub raw: RawCatalogFile,
    /// ISO timestamp of the fetch that produced `raw`.
    pub fetched_at: String,
    /// Served from an expired cache (offline, or the refresh failed).
    pub stale: bool,
    /// Why the data is stale, and/or an unexpected schema version.
    pub warning: Option<String>,
}

/// No catalog at all: neither cache nor network. The text is user-facing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogUnavailable(pub String);

impl fmt::Display for CatalogUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CatalogUnavailable {}

pub type LoadResult = Result<CatalogLoad, CatalogUnavailable>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    etag: Option<String>,
    fetched_at: String,
    schema_version: String,
    api_base_url: String,
}

impl Meta {
    fn to_json(&self) -> String {
        serde_json::to_string(self).expect("meta serialises")
    }
}

/// A usable cache entry.
#[derive(Debug, Clone)]
pub struct Cached {
    raw: RawCatalogFile,
    meta: Meta,
    fetched_ms: i64,
}

impl Cached {
    /// The cache entry in `meta` and `catalog` (the files' text; `None` when missing or
    /// unreadable), or `None` when it is unusable or was written for another `api_base_url`.
    pub fn parse(meta: Option<&str>, catalog: Option<&str>, api_base_url: &str) -> Option<Cached> {
        let meta: Meta = serde_json::from_str(meta?).ok()?;
        let fetched_ms = parse_timestamp(&meta.fetched_at)?;
        if meta.api_base_url != api_base_url {
            return None;
        }
        let raw = parse_raw(catalog?).ok()?;
        Some(Cached {
            raw,
            meta,
            fetched_ms,
        })
    }
}

/// A catalog response body, which must have an array `result`.
fn parse_raw(text: &str) -> Result<RawCatalogFile, String> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if !v.get("result").is_some_and(|r| r.is_array()) {
        return Err("unexpected response shape".into());
    }
    serde_json::from_value(v).map_err(|e| e.to_string())
}

fn schema_warning(raw: &RawCatalogFile) -> Option<String> {
    let major = raw.schema_version.split('.').next().unwrap_or("");
    (major != KNOWN_SCHEMA_MAJOR).then(|| {
        format!(
            "Unexpected endoflife.date schema version {}; results may be incomplete.",
            raw.schema_version
        )
    })
}

fn load(raw: RawCatalogFile, fetched_at: String, stale_reason: Option<String>) -> CatalogLoad {
    let parts: Vec<String> = [stale_reason, schema_warning(&raw)]
        .into_iter()
        .flatten()
        .collect();
    CatalogLoad {
        raw,
        fetched_at,
        stale: false,
        warning: (!parts.is_empty()).then(|| parts.join(" ")),
    }
}

fn fresh(c: Cached) -> CatalogLoad {
    load(c.raw, c.meta.fetched_at, None)
}

fn stale(c: Cached, now: Timestamp, reason: &str) -> CatalogLoad {
    let days = (now.0 - c.fetched_ms).max(0).div_euclid(DAY_MS);
    let plural = if days == 1 { "" } else { "s" };
    let why = format!("endoflife.date data is {days} day{plural} old ({reason})");
    CatalogLoad {
        stale: true,
        ..load(c.raw, c.meta.fetched_at, Some(why))
    }
}

/// What the host does next.
#[derive(Debug)]
pub enum Step {
    /// The load is decided without the network.
    Done(LoadResult),
    /// Fetch, then call [`PendingFetch::finish`].
    Fetch(PendingFetch),
}

/// A catalog fetch the host must perform.
#[derive(Debug)]
pub struct PendingFetch {
    pub url: String,
    pub headers: Headers,
    cached: Option<Cached>,
    api_base_url: String,
}

/// The result of a fetch, and the cache files to write (`(file name, contents)`, in order).
#[derive(Debug)]
pub struct Fetched {
    pub load: LoadResult,
    pub writes: Vec<(&'static str, String)>,
}

/// Decide a load from the request, the cache entry ([`Cached::parse`]) and the time.
pub fn start(req: &CatalogRequest, cached: Option<Cached>, now: Timestamp) -> Step {
    let is_fresh = cached.as_ref().is_some_and(|c| {
        let age = (now.0 - c.fetched_ms) as f64;
        age >= 0.0 && age < req.ttl_hours * HOUR_MS
    });
    if req.offline {
        return Step::Done(match cached {
            None => Err(CatalogUnavailable(
                "No cached endoflife.date data is available and offline mode is on.".into(),
            )),
            Some(c) if is_fresh => Ok(fresh(c)),
            Some(c) => Ok(stale(c, now, "offline mode")),
        });
    }
    match cached {
        Some(c) if is_fresh && !req.refresh => Step::Done(Ok(fresh(c))),
        cached => {
            let headers = cached
                .as_ref()
                .and_then(|c| c.meta.etag.clone())
                .filter(|e| !e.is_empty())
                .map(|e| vec![("If-None-Match".to_string(), e)])
                .unwrap_or_default();
            Step::Fetch(PendingFetch {
                url: format!("{}/products/full", req.api_base_url),
                headers,
                cached,
                api_base_url: req.api_base_url.clone(),
            })
        }
    }
}

impl PendingFetch {
    /// The load from the fetch outcome (`Err` is the network error text); `now` is the time the
    /// response arrived.
    pub fn finish(self, res: Result<Response, String>, now: Timestamp) -> Fetched {
        let fetched_at = iso_timestamp(now.0);
        let failure = match res {
            Ok(r) if r.status == 304 && self.cached.is_some() => {
                let c = self.cached.expect("checked");
                let meta = Meta {
                    fetched_at: fetched_at.clone(),
                    ..c.meta
                };
                return Fetched {
                    writes: vec![(META_FILE, meta.to_json())],
                    load: Ok(load(c.raw, fetched_at, None)),
                };
            }
            Ok(r) if r.status == 200 => match parse_raw(&r.body) {
                Ok(raw) => {
                    let meta = Meta {
                        etag: r.header("etag").map(String::from),
                        fetched_at: fetched_at.clone(),
                        schema_version: raw.schema_version.clone(),
                        api_base_url: self.api_base_url,
                    };
                    return Fetched {
                        writes: vec![(CATALOG_FILE, r.body), (META_FILE, meta.to_json())],
                        load: Ok(load(raw, fetched_at, None)),
                    };
                }
                Err(e) => e,
            },
            Ok(r) => format!("HTTP {}", r.status),
            Err(e) => e,
        };
        Fetched {
            writes: vec![],
            load: match self.cached {
                Some(c) => Ok(stale(c, now, &format!("refresh failed: {failure}"))),
                None => Err(CatalogUnavailable(format!(
                    "Could not load endoflife.date data: {failure}"
                ))),
            },
        }
    }
}
