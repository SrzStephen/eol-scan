//! Port of `packages/cli/src/lsp/workspace.ts`: per-folder state, config reload, scanning and the
//! diagnostics bookkeeping that clears stale publishes.

use eol_core::catalog::Catalog;
use eol_core::config::{
    default_config, parse_config, Config, ConfigError, ConfigWarning, Unrecognised,
};
use eol_core::detectors::all_detectors;
use eol_core::engine::{scan, InventoryItem, ScanError, ScanOptions};
use eol_core::host::Host;
use eol_core::types::Tier;

use crate::commands::find_config_file;
use crate::diagnostics::{config_diagnostics, map_set, to_diagnostics, Severities, UriMap};
use crate::protocol::SeverityOverride;
use crate::uri::{file_uri_to_path, path_to_file_uri, trim_trailing_slashes};

#[derive(Debug, Clone)]
pub struct FolderState {
    pub uri: String,
    pub name: String,
    /// Absolute `/`-separated path (the scan root).
    pub path: String,
    pub config: Config,
    pub config_path: Option<String>,
    pub config_error: Option<ConfigError>,
    pub config_warnings: Vec<ConfigWarning>,
    pub items: Vec<InventoryItem>,
    pub errors: Vec<ScanError>,
    /// URIs this folder has published non-empty diagnostics for, so stale ones can be cleared
    /// (insertion order, like a JS `Set`).
    pub published: Vec<String>,
    /// Bumped by every debounce schedule and on removal; a pending debounce whose generation is
    /// stale does nothing (TS `clearTimeout`).
    pub debounce_gen: u64,
}

pub fn new_folder(uri: &str, name: &str) -> FolderState {
    FolderState {
        uri: uri.into(),
        name: name.into(),
        path: trim_trailing_slashes(&file_uri_to_path(uri)).to_string(),
        config: default_config(),
        config_path: None,
        config_error: None,
        config_warnings: vec![],
        items: vec![],
        errors: vec![],
        published: vec![],
        debounce_gen: 0,
    }
}

/// Reads the folder's own config. An invalid file is reported as a diagnostic and defaults are
/// used instead.
pub fn reload_config(f: &mut FolderState, host: &dyn Host) {
    f.config_error = None;
    f.config_path = None;
    f.config_warnings = vec![];
    let Some(found) = find_config_file(host, &f.path) else {
        f.config = default_config();
        return;
    };
    match found.text {
        Err(message) => {
            // TS: a non-ConfigError (the read failed) has no path, so no config diagnostics.
            f.config = default_config();
            f.config_error = Some(ConfigError {
                message,
                line: None,
                column: None,
            });
        }
        Ok(text) => match parse_config(&text) {
            Ok(lc) => {
                f.config = lc.config;
                f.config_warnings = lc.warnings;
                f.config_path = Some(found.path);
            }
            Err(mut errors) => {
                f.config = default_config();
                f.config_error = Some(errors.remove(0));
                f.config_path = Some(found.path);
            }
        },
    }
}

pub fn scan_folder(f: &mut FolderState, host: &dyn Host, catalog: &Catalog, today: &str) {
    let r = scan(
        host,
        &ScanOptions {
            root: f.path.clone(),
            files: None,
            config: f.config.clone(),
            catalog,
            today: today.into(),
        },
    );
    let keep_unknown = f.config.unrecognised == Unrecognised::Hint;
    f.items = r
        .items
        .into_iter()
        .filter(|i| i.tier() != Tier::Unknown || keep_unknown)
        .collect();
    f.errors = r.errors;
}

pub fn severities_for(f: &FolderState, o: Option<&SeverityOverride>) -> Severities {
    let t = &f.config.tiers;
    Severities {
        red: o.and_then(|o| o.red).unwrap_or(t.red.severity),
        yellow: o.and_then(|o| o.yellow).unwrap_or(t.yellow.severity),
        orange: o.and_then(|o| o.orange).unwrap_or(t.orange.severity),
    }
}

/// All diagnostics for a folder keyed by file URI, plus empty lists for URIs that dropped out
/// since the last publish.
pub fn folder_diagnostics(f: &mut FolderState, o: Option<&SeverityOverride>) -> UriMap {
    let mut map = to_diagnostics(
        &f.items,
        &f.uri,
        &severities_for(f, o),
        f.config.unrecognised,
    );
    if let Some(p) = &f.config_path {
        let cd = config_diagnostics(f.config_error.as_ref(), &f.config_warnings);
        if !cd.is_empty() {
            map_set(&mut map, path_to_file_uri(p), cd);
        }
    }
    for u in &f.published {
        if !map.iter().any(|(k, _)| k == u) {
            map.push((u.clone(), vec![]));
        }
    }
    f.published = map
        .iter()
        .filter(|(_, d)| !d.is_empty())
        .map(|(u, _)| u.clone())
        .collect();
    map
}

pub fn clear_folder(f: &mut FolderState) -> UriMap {
    std::mem::take(&mut f.published)
        .into_iter()
        .map(|u| (u, vec![]))
        .collect()
}

/// Every detector glob plus `**/.eolrc.toml`, deduplicated in first-seen order.
pub fn watcher_globs() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let detectors = all_detectors();
    let globs = detectors
        .iter()
        .flat_map(|d| d.globs().iter().copied())
        .chain(std::iter::once("**/.eolrc.toml"));
    for g in globs {
        if !out.iter().any(|x| x == g) {
            out.push(g.to_string());
        }
    }
    out
}
