//! Port of `packages/core/src/net/cache.ts`: the on-disk endoflife.date catalog cache.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};

use eol_core::host::{Headers, Response, Timestamp};
use eol_core::types::RawCatalogFile;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq)]
pub struct CatalogLoad {
    pub raw: RawCatalogFile,
    pub fetched_at: String,
    pub stale: bool,
    pub warning: Option<String>,
}

/// No catalog at all: neither cache nor network (fatal, exit 2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogUnavailableError(pub String);

impl fmt::Display for CatalogUnavailableError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CatalogUnavailableError {}

pub type FetchFn<'a> = dyn Fn(&str, &Headers) -> eol_core::host::Result<Response> + 'a;

pub struct LoadCatalogOptions<'a> {
    /// Cache directory; `None` runs without an on-disk cache (every load fetches, nothing is
    /// written), used when no home directory can be determined.
    pub dir: Option<PathBuf>,
    pub ttl_hours: f64,
    pub api_base_url: String,
    pub fetch: &'a FetchFn<'a>,
    pub now: &'a dyn Fn() -> Timestamp,
    pub offline: bool,
    pub refresh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    etag: Option<String>,
    fetched_at: String,
    schema_version: String,
    api_base_url: String,
}

const KNOWN_SCHEMA_MAJOR: &str = "1";
const HOUR_MS: f64 = 3_600_000.0;
const DAY_MS: i64 = 24 * 3_600_000;

/// TS `defaultCacheDir(env, platform, home)`.
pub fn default_cache_dir(env: &HashMap<String, String>, platform: &str, home: &str) -> String {
    let get = |k: &str| env.get(k).filter(|v| !v.is_empty());
    if let Some(o) = get("EOL_SCAN_CACHE_DIR") {
        return o.clone();
    }
    if platform == "win32" {
        let base = get("LOCALAPPDATA")
            .cloned()
            .unwrap_or_else(|| format!("{home}\\AppData\\Local"));
        return format!("{base}\\eol-scan");
    }
    if platform == "darwin" {
        return format!("{home}/Library/Caches/eol-scan");
    }
    match get("XDG_CACHE_HOME") {
        Some(x) => format!("{x}/eol-scan"),
        None => format!("{home}/.cache/eol-scan"),
    }
}

/// `Date.parse` for the ISO timestamps the cache writes; `None` stands for `NaN`.
fn parse_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// `Date.prototype.toISOString`: `YYYY-MM-DDTHH:mm:ss.sssZ` in UTC.
pub fn to_iso_string(t: Timestamp) -> String {
    chrono::DateTime::from_timestamp_millis(t.0)
        .map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_else(|| "Invalid Date".into())
}

fn unique_suffix() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    format!("{:012x}", h.finish() & 0xffff_ffff_ffff)
}

/// Write to a unique temp file, then rename over `file`; the temp file never outlives a failure.
fn atomic_write(file: &Path, data: &str) -> std::io::Result<()> {
    let tmp = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.display(),
        std::process::id(),
        unique_suffix()
    ));
    let r = std::fs::write(&tmp, data).and_then(|()| std::fs::rename(&tmp, file));
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r
}

struct Cached {
    raw: RawCatalogFile,
    meta: Meta,
    fetched_ms: i64,
}

fn read_cache(dir: &Path, api_base_url: &str) -> Option<Cached> {
    let meta: Meta =
        serde_json::from_str(&std::fs::read_to_string(dir.join("meta.json")).ok()?).ok()?;
    let fetched_ms = parse_ms(&meta.fetched_at)?;
    if meta.api_base_url != api_base_url {
        return None;
    }
    let raw = parse_raw(&std::fs::read_to_string(dir.join("catalog.json")).ok()?).ok()?;
    Some(Cached {
        raw,
        meta,
        fetched_ms,
    })
}

/// `JSON.parse` plus the `Array.isArray(raw.result)` shape check.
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

fn result(
    raw: RawCatalogFile,
    fetched_at: String,
    stale: bool,
    stale_warning: Option<String>,
) -> CatalogLoad {
    let parts: Vec<String> = [stale_warning, schema_warning(&raw)]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect();
    CatalogLoad {
        raw,
        fetched_at,
        stale,
        warning: (!parts.is_empty()).then(|| parts.join(" ")),
    }
}

/// Port of `loadCatalog`: fresh cache, else fetch (conditional on the ETag), else stale cache with a
/// warning, else [`CatalogUnavailableError`]. Cache writes are best-effort.
pub fn load_catalog(opts: &LoadCatalogOptions) -> Result<CatalogLoad, CatalogUnavailableError> {
    let dir = opts.dir.as_deref();
    let cached = dir.and_then(|d| read_cache(d, &opts.api_base_url));
    let now = (opts.now)();

    let stale_result = |c: Cached, reason: &str| {
        let days = ((now.0 - c.fetched_ms).max(0)).div_euclid(DAY_MS);
        let plural = if days == 1 { "" } else { "s" };
        result(
            c.raw,
            c.meta.fetched_at,
            true,
            Some(format!(
                "endoflife.date data is {days} day{plural} old ({reason})"
            )),
        )
    };

    let fresh = cached.as_ref().is_some_and(|c| {
        let age = (now.0 - c.fetched_ms) as f64;
        age >= 0.0 && age < opts.ttl_hours * HOUR_MS
    });

    if opts.offline {
        let Some(c) = cached else {
            return Err(CatalogUnavailableError(
                "No cached endoflife.date data is available and offline mode is on.".into(),
            ));
        };
        return Ok(if fresh {
            result(c.raw, c.meta.fetched_at, false, None)
        } else {
            stale_result(c, "offline mode")
        });
    }
    if fresh && !opts.refresh {
        let c = cached.expect("fresh implies cached");
        return Ok(result(c.raw, c.meta.fetched_at, false, None));
    }

    let mut headers: Headers = Vec::new();
    if let Some(etag) = cached
        .as_ref()
        .and_then(|c| c.meta.etag.as_ref())
        .filter(|e| !e.is_empty())
    {
        headers.push(("If-None-Match".into(), etag.clone()));
    }

    let failure = match (opts.fetch)(&format!("{}/products/full", opts.api_base_url), &headers) {
        Ok(res) if res.status == 304 && cached.is_some() => {
            let c = cached.expect("checked");
            let fetched_at = to_iso_string((opts.now)());
            let meta = Meta {
                fetched_at: fetched_at.clone(),
                ..c.meta
            };
            if let Some(dir) = dir {
                let _ = std::fs::create_dir_all(dir).and_then(|()| {
                    atomic_write(
                        &dir.join("meta.json"),
                        &serde_json::to_string(&meta).expect("meta serialises"),
                    )
                });
            }
            return Ok(result(c.raw, fetched_at, false, None));
        }
        Ok(res) if res.status == 200 => match parse_raw(&res.body) {
            Ok(raw) => {
                let fetched_at = to_iso_string((opts.now)());
                let meta = Meta {
                    etag: res.header("etag").map(String::from),
                    fetched_at: fetched_at.clone(),
                    schema_version: raw.schema_version.clone(),
                    api_base_url: opts.api_base_url.clone(),
                };
                if let Some(dir) = dir {
                    let _ = std::fs::create_dir_all(dir)
                        .and_then(|()| atomic_write(&dir.join("catalog.json"), &res.body))
                        .and_then(|()| {
                            atomic_write(
                                &dir.join("meta.json"),
                                &serde_json::to_string(&meta).expect("meta serialises"),
                            )
                        });
                }
                return Ok(result(raw, fetched_at, false, None));
            }
            Err(e) => e,
        },
        Ok(res) => format!("HTTP {}", res.status),
        Err(e) => e.to_string(),
    };
    match cached {
        Some(c) => Ok(stale_result(c, &format!("refresh failed: {failure}"))),
        None => Err(CatalogUnavailableError(format!(
            "Could not load endoflife.date data: {failure}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_strings() {
        assert_eq!(
            to_iso_string(Timestamp(1_767_225_600_000)),
            "2026-01-01T00:00:00.000Z"
        );
        assert_eq!(
            to_iso_string(Timestamp(1_767_225_600_123)),
            "2026-01-01T00:00:00.123Z"
        );
        assert_eq!(
            parse_ms("2026-01-01T00:00:00.000Z"),
            Some(1_767_225_600_000)
        );
        assert_eq!(parse_ms("nope"), None);
    }
}
