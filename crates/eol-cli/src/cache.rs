//! The on-disk endoflife.date catalog cache: file I/O around the policy in
//! [`eol_core::catalog_cache`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use eol_core::catalog_cache::{start, Cached, CatalogRequest, Step, CATALOG_FILE, META_FILE};
pub use eol_core::catalog_cache::{CatalogLoad, CatalogUnavailable};
use eol_core::host::{Headers, Response, Timestamp};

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

/// The per-platform cache directory (`EOL_SCAN_CACHE_DIR` overrides it).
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

/// Load the catalog through the cache in `opts.dir` (see [`eol_core::catalog_cache`]).
pub fn load_catalog(opts: &LoadCatalogOptions) -> Result<CatalogLoad, CatalogUnavailable> {
    let dir = opts.dir.as_deref();
    let read = |name: &str| dir.and_then(|d| std::fs::read_to_string(d.join(name)).ok());
    let req = CatalogRequest {
        ttl_hours: opts.ttl_hours,
        api_base_url: opts.api_base_url.clone(),
        offline: opts.offline,
        refresh: opts.refresh,
    };
    let cached = Cached::parse(
        read(META_FILE).as_deref(),
        read(CATALOG_FILE).as_deref(),
        &req.api_base_url,
    );
    let pending = match start(&req, cached, (opts.now)()) {
        Step::Done(r) => return r,
        Step::Fetch(p) => p,
    };
    let res = (opts.fetch)(&pending.url, &pending.headers).map_err(|e| e.to_string());
    let fetched = pending.finish(res, (opts.now)());
    if let Some(dir) = dir {
        // Best-effort: a failed write leaves the next load to fetch again.
        let _ = std::fs::create_dir_all(dir).and_then(|()| {
            fetched
                .writes
                .iter()
                .try_for_each(|(name, text)| atomic_write(&dir.join(name), text))
        });
    }
    fetched.load
}
