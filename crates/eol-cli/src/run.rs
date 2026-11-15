//! Port of `packages/cli/src/run.ts`: the `eol-scan` entry point with injectable I/O.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use eol_core::catalog::Catalog;
use eol_core::config::{default_config, parse_config, ConfigError, LoadedConfig, Unrecognised};
use eol_core::engine::{scan, InventoryItem, ScanError, ScanOptions, ScanResult};
use eol_core::host::{Headers, Host, Timestamp};
use eol_core::types::Tier;

use crate::args::{parse, FailOn, Format, Parsed};
use crate::cache::{
    default_cache_dir, load_catalog, CatalogLoad, CatalogUnavailableError, LoadCatalogOptions,
};
use crate::format::{
    format_json, format_sarif, format_table, tier_rank, CatalogMeta, SarifOptions, Severities,
    TableOptions,
};
use crate::host::{node_fs_error, read_text, NativeHost};
use crate::tls::{build_ca_bundle, node_platform, CaDeps};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// TS `CliIo`.
pub struct CliIo<'a> {
    pub stdout: &'a mut dyn Write,
    pub stderr: &'a mut dyn Write,
    pub is_tty: bool,
    pub stderr_is_tty: bool,
    pub env: HashMap<String, String>,
    pub cwd: PathBuf,
    pub now: &'a dyn Fn() -> Timestamp,
}

pub type LoadCatalogFn<'a> =
    dyn Fn(&LoadCatalogOptions) -> Result<CatalogLoad, CatalogUnavailableError> + 'a;

/// TS `CliDeps`.
#[derive(Default)]
pub struct CliDeps<'a> {
    pub load_catalog: Option<&'a LoadCatalogFn<'a>>,
}

/// Lexical `path.resolve(cwd, p)`: absolute, `.`/`..` folded, no trailing separator, no symlinks resolved.
pub fn resolve(cwd: &Path, p: &str) -> PathBuf {
    let joined = if Path::new(p).is_absolute() {
        PathBuf::from(p)
    } else {
        cwd.join(p)
    };
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                out.push(c.as_os_str())
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if out.parent().is_some() {
                    out.pop();
                }
            }
        }
    }
    out
}

/// `posix(relative(base, root))` for two resolved paths.
fn relative_posix(base: &Path, to: &Path) -> String {
    let a: Vec<Component> = base.components().collect();
    let b: Vec<Component> = to.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts: Vec<String> = vec!["..".into(); a.len() - common];
    parts.extend(
        b[common..]
            .iter()
            .map(|c| c.as_os_str().to_string_lossy().into_owned()),
    );
    parts.join("/")
}

fn git_root(start: &Path) -> Option<PathBuf> {
    let mut dir = start.to_path_buf();
    loop {
        if dir.join(".git").exists() {
            return Some(dir);
        }
        if !dir.pop() {
            return None;
        }
    }
}

const CONFIG_FILE: &str = ".eolrc.toml";

/// TS `findConfigFile(startDir)`: nearest `.eolrc.toml`, not above the enclosing git root.
fn find_config_file(start: &Path) -> Option<PathBuf> {
    let stop = git_root(start);
    let mut dir = start.to_path_buf();
    loop {
        let candidate = dir.join(CONFIG_FILE);
        if candidate.is_file() {
            return Some(candidate);
        }
        if stop.as_deref() == Some(dir.as_path()) || !dir.pop() {
            return None;
        }
    }
}

enum Fatal {
    Message(String),
    Config { path: String, error: ConfigError },
    CatalogUnavailable(String),
}

struct Loaded {
    config: LoadedConfig,
    path: Option<String>,
}

/// TS `loadConfig(root, { path })`.
fn load_config(root: &Path, explicit: Option<&Path>) -> Result<Loaded, Fatal> {
    let path = match explicit {
        Some(p) => Some(p.to_path_buf()),
        None => find_config_file(root),
    };
    let Some(path) = path else {
        return Ok(Loaded {
            config: LoadedConfig {
                config: default_config(),
                warnings: vec![],
            },
            path: None,
        });
    };
    let ps = path.to_string_lossy().into_owned();
    let text = read_text(&path).map_err(Fatal::Message)?;
    match parse_config(&text) {
        Ok(config) => Ok(Loaded {
            config,
            path: Some(ps),
        }),
        Err(mut errors) => Err(Fatal::Config {
            path: ps,
            error: errors.remove(0),
        }),
    }
}

struct Target {
    root: PathBuf,
    files: Option<Vec<String>>,
    prefix: String,
}

fn plan_targets(paths: &[String], cwd: &Path) -> (PathBuf, Vec<Target>) {
    let cwd = resolve(cwd, ".");
    let base = git_root(&cwd).unwrap_or_else(|| cwd.clone());
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for p in paths {
        let abs = resolve(&cwd, p);
        match std::fs::metadata(&abs) {
            Ok(m) if m.is_dir() => dirs.push(abs),
            Ok(_) => files.push(abs),
            Err(_) => {}
        }
    }
    if paths.is_empty() {
        dirs.push(cwd.clone());
    }
    let several = dirs.len() + usize::from(!files.is_empty()) > 1;
    let mut targets: Vec<Target> = dirs
        .into_iter()
        .map(|root| {
            let prefix = if several {
                relative_posix(&base, &root)
            } else {
                String::new()
            };
            Target {
                root,
                files: None,
                prefix,
            }
        })
        .collect();
    if !files.is_empty() {
        targets.push(Target {
            root: base.clone(),
            files: Some(
                files
                    .iter()
                    .map(|f| f.to_string_lossy().into_owned())
                    .collect(),
            ),
            prefix: String::new(),
        });
    }
    (base, targets)
}

fn with_prefix(prefix: &str, p: &str) -> String {
    if prefix.is_empty() {
        p.to_string()
    } else {
        format!("{prefix}/{p}")
    }
}

/// The home directory: `HOME` (`USERPROFILE` on Windows) from `env`, else `fallback` (the OS
/// lookup, e.g. the passwd entry). `None` when neither gives a non-empty path.
fn home_dir(
    env: &HashMap<String, String>,
    fallback: impl FnOnce() -> Option<PathBuf>,
) -> Option<String> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env.get(key).filter(|h| !h.is_empty()).cloned().or_else(|| {
        fallback()
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|h| !h.is_empty())
    })
}

/// The catalog cache directory, or `None` (run without an on-disk cache) when it would be
/// derived from a home directory that cannot be determined, rather than writing under `/.cache`.
fn cache_dir(env: &HashMap<String, String>, platform: &str, home: Option<&str>) -> Option<String> {
    if let Some(h) = home {
        return Some(default_cache_dir(env, platform, h));
    }
    let set = |k: &str| env.get(k).is_some_and(|v| !v.is_empty());
    let without_home = set("EOL_SCAN_CACHE_DIR")
        || match platform {
            "win32" => set("LOCALAPPDATA"),
            "darwin" => false,
            _ => set("XDG_CACHE_HOME"),
        };
    without_home.then(|| default_cache_dir(env, platform, ""))
}

/// `^\d{4}-\d{2}-\d{2}$`
fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

/// TS `todayIso(now)`: the local calendar date.
fn today_iso(now: Timestamp) -> String {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_millis_opt(now.0)
        .single()
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// Run `eol-scan` with `argv` (without the program name); returns the exit code.
pub fn run_cli(argv: &[String], io: &mut CliIo, deps: &CliDeps) -> i32 {
    let (paths, opts) = match parse(argv, VERSION, io.stdout, io.stderr) {
        Parsed::Exit(code) => return code,
        Parsed::Run { paths, opts } => (paths, opts),
    };
    #[allow(deprecated)] // Correct on Unix and on Windows since Rust 1.85; only used as a fallback.
    let home = home_dir(&io.env, std::env::home_dir);
    let cache_dir = cache_dir(&io.env, node_platform(), home.as_deref());
    match run(&paths, &opts, io, deps, cache_dir.as_deref()) {
        Ok(code) => code,
        Err(f) => {
            let msg = match f {
                Fatal::Message(m) => format!("eol-scan: {m}\n"),
                Fatal::Config { path, error } => {
                    let place = match error.line {
                        Some(l) => format!("{path}:{}:{}", l + 1, error.column.unwrap_or(0) + 1),
                        None => path,
                    };
                    format!("eol-scan: {place}: {}\n", error.message)
                }
                Fatal::CatalogUnavailable(m) => match &cache_dir {
                    Some(dir) => format!(
                        "eol-scan: {m}\nHint: connect to the network once to populate the cache ({dir}), then retry; drop --offline if it is set.\n"
                    ),
                    None => format!(
                        "eol-scan: {m}\nHint: no cache directory (home directory unknown; set HOME or EOL_SCAN_CACHE_DIR), so the network is needed on every run; drop --offline if it is set.\n"
                    ),
                },
            };
            let _ = io.stderr.write_all(msg.as_bytes());
            2
        }
    }
}

fn run(
    paths: &[String],
    opts: &crate::args::Options,
    io: &mut CliIo,
    deps: &CliDeps,
    cache_dir: Option<&str>,
) -> Result<i32, Fatal> {
    if let Some(t) = &opts.today {
        if !is_iso_date(t) {
            return Err(Fatal::Message(format!(
                "--today must be YYYY-MM-DD, got \"{t}\""
            )));
        }
    }
    let today = opts.today.clone().unwrap_or_else(|| today_iso((io.now)()));

    let bundle = build_ca_bundle(&CaDeps::native(&io.env)).map_err(|e| Fatal::Message(e.0))?;
    if opts.debug_tls {
        for s in &bundle.sources {
            let path = s.path.as_ref().map(|p| format!(" {p}")).unwrap_or_default();
            let _ = writeln!(
                io.stderr,
                "trust: {}{path} ({} certificates)",
                s.kind, s.count
            );
        }
    }
    for w in &bundle.warnings {
        let _ = writeln!(io.stderr, "eol-scan: warning: {w}");
    }

    let (base, targets) = plan_targets(paths, &io.cwd);
    // No existing path (e.g. pre-commit passing only deleted files): scan nothing, but still load config from base.
    let config_roots: Vec<PathBuf> = if targets.is_empty() {
        vec![base.clone()]
    } else {
        targets.iter().map(|t| t.root.clone()).collect()
    };
    let explicit = opts.config.as_ref().map(|c| resolve(&io.cwd, c));
    let mut configs = Vec::new();
    for root in &config_roots {
        let lc = load_config(root, explicit.as_deref())?;
        for w in &lc.config.warnings {
            let _ = writeln!(
                io.stderr,
                "eol-scan: warning: {}:{}: {}",
                lc.path.as_deref().unwrap_or(CONFIG_FILE),
                w.line + 1,
                w.message
            );
        }
        configs.push(lc.config.config);
    }
    let catalog_config = configs[0].clone();

    let host = NativeHost::new(bundle.ca.clone(), &io.env);
    let loaded = {
        let stderr = RefCell::new(&mut *io.stderr);
        let progress_shown = Cell::new(false);
        let stderr_is_tty = io.stderr_is_tty;
        let fetch = |url: &str, headers: &Headers| {
            if stderr_is_tty && !progress_shown.get() {
                progress_shown.set(true);
                let _ = stderr
                    .borrow_mut()
                    .write_all("fetching endoflife.date data…".as_bytes());
            }
            host.fetch(url, headers)
        };
        let lopts = LoadCatalogOptions {
            dir: cache_dir.map(PathBuf::from),
            ttl_hours: catalog_config.cache_ttl_hours,
            api_base_url: catalog_config.api_base_url.clone(),
            fetch: &fetch,
            now: io.now,
            offline: opts.offline,
            refresh: opts.refresh,
        };
        let r = match deps.load_catalog {
            Some(f) => f(&lopts),
            None => load_catalog(&lopts),
        };
        if progress_shown.get() {
            let _ = stderr.borrow_mut().write_all(b"\r\x1b[2K");
        }
        r.map_err(|e| Fatal::CatalogUnavailable(e.0))?
    };
    if let Some(w) = &loaded.warning {
        let _ = writeln!(io.stderr, "eol-scan: warning: {w}");
    }
    let catalog = Catalog::build(loaded.raw);

    let mut result = ScanResult {
        items: vec![],
        errors: vec![],
    };
    for (t, config) in targets.iter().zip(&configs) {
        let r = scan(
            &host,
            &ScanOptions {
                root: t.root.to_string_lossy().into_owned(),
                files: t.files.clone(),
                config: config.clone(),
                catalog: &catalog,
                today: today.clone(),
            },
        );
        // TS fails the run when the directory walk throws; the engine reports it as a scan error.
        if let Some(e) = r
            .errors
            .iter()
            .find(|e| e.message.starts_with("Could not list files"))
        {
            return Err(Fatal::Message(e.message.clone()));
        }
        let keep_unknown = config.unrecognised == Unrecognised::Hint;
        result.items.extend(
            r.items
                .into_iter()
                .filter(|i| i.tier != Tier::Unknown || keep_unknown)
                .map(|i| {
                    if t.prefix.is_empty() {
                        i
                    } else {
                        InventoryItem {
                            file: with_prefix(&t.prefix, &i.file),
                            anchor_file: with_prefix(&t.prefix, &i.anchor_file),
                            ..i
                        }
                    }
                }),
        );
        result
            .errors
            .extend(r.errors.into_iter().map(|e| ScanError {
                file: with_prefix(&t.prefix, &e.file),
                message: e.message,
            }));
    }
    for e in &result.errors {
        let _ = writeln!(io.stderr, "eol-scan: warning: {}: {}", e.file, e.message);
    }

    let no_color = io.env.get("NO_COLOR").is_some_and(|v| !v.is_empty());
    let color = io.is_tty && !no_color && opts.output.is_none();
    let tiers = &catalog_config.tiers;
    let text = match opts.format {
        Format::Json => format_json(
            &result,
            &CatalogMeta {
                fetched_at: loaded.fetched_at.clone(),
                stale: loaded.stale,
            },
        ),
        Format::Sarif => crate::format::json::to_pretty_json(&format_sarif(
            &result,
            &SarifOptions {
                tool_version: VERSION,
                severities: Severities {
                    red: tiers.red.severity,
                    yellow: tiers.yellow.severity,
                    orange: tiers.orange.severity,
                },
            },
        )),
        Format::Table => format_table(
            &result,
            &TableOptions {
                color,
                hint: io.is_tty && opts.output.is_none(),
                catalog_warning: None,
            },
        ),
    };
    match &opts.output {
        Some(out) => {
            let file = resolve(&io.cwd, out);
            std::fs::write(&file, &text).map_err(|e| {
                Fatal::Message(format!(
                    "Could not write {out}: {}",
                    node_fs_error(&e, "open", &file.to_string_lossy())
                ))
            })?;
        }
        None => {
            let _ = io.stdout.write_all(text.as_bytes());
        }
    }

    let threshold = match opts.fail_on {
        FailOn::None => None,
        FailOn::Orange => tier_rank(Tier::Orange),
        FailOn::Yellow => tier_rank(Tier::Yellow),
        FailOn::Red => tier_rank(Tier::Red),
    };
    let failing = threshold.is_some_and(|th| {
        result
            .items
            .iter()
            .any(|i| i.ignored_by.is_none() && tier_rank(i.tier).is_some_and(|r| r >= th))
    });
    Ok(i32::from(failing))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn resolve_is_lexical() {
        let cwd = Path::new("/a/b");
        assert_eq!(resolve(cwd, "."), PathBuf::from("/a/b"));
        assert_eq!(resolve(cwd, "../c/./d/"), PathBuf::from("/a/c/d"));
        assert_eq!(resolve(cwd, "/x/../../y"), PathBuf::from("/y"));
        assert_eq!(
            relative_posix(Path::new("/a/b"), Path::new("/a/b/c/d")),
            "c/d"
        );
        assert_eq!(relative_posix(Path::new("/a/b"), Path::new("/a/x")), "../x");
        assert_eq!(relative_posix(Path::new("/a/b"), Path::new("/a/b")), "");
    }

    #[test]
    fn iso_date_shape() {
        assert!(is_iso_date("2026-01-01"));
        assert!(!is_iso_date("2026-1-01"));
        assert!(!is_iso_date("yesterday"));
        assert!(!is_iso_date("2026-01-0a"));
    }

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn home_dir_prefers_env_then_falls_back() {
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let none = || None;
        let pw = || Some(PathBuf::from("/from/passwd"));
        assert_eq!(home_dir(&env(&[(key, "/h")]), pw).as_deref(), Some("/h"));
        assert_eq!(
            home_dir(&env(&[(key, "")]), pw).as_deref(),
            Some("/from/passwd")
        );
        assert_eq!(home_dir(&env(&[]), pw).as_deref(), Some("/from/passwd"));
        assert_eq!(home_dir(&env(&[]), none), None);
        assert_eq!(home_dir(&env(&[]), || Some(PathBuf::new())), None);
    }

    #[test]
    fn no_home_means_no_cache_unless_a_cache_dir_is_configured() {
        // Never `/.cache/eol-scan` from an empty home.
        assert_eq!(cache_dir(&env(&[]), "linux", None), None);
        assert_eq!(cache_dir(&env(&[]), "darwin", None), None);
        assert_eq!(cache_dir(&env(&[]), "win32", None), None);
        assert_eq!(
            cache_dir(&env(&[("EOL_SCAN_CACHE_DIR", "/c")]), "linux", None).as_deref(),
            Some("/c")
        );
        assert_eq!(
            cache_dir(&env(&[("XDG_CACHE_HOME", "/x")]), "linux", None).as_deref(),
            Some("/x/eol-scan")
        );
        assert_eq!(
            cache_dir(&env(&[("XDG_CACHE_HOME", "/x")]), "darwin", None),
            None
        );
        assert_eq!(
            cache_dir(&env(&[("LOCALAPPDATA", "C:\\L")]), "win32", None).as_deref(),
            Some("C:\\L\\eol-scan")
        );
        assert_eq!(
            cache_dir(&env(&[]), "linux", Some("/h")).as_deref(),
            Some("/h/.cache/eol-scan")
        );
    }
}
