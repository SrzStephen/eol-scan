//! The `--format json` report: the scan result with a version and catalog metadata.

use eol_core::engine::{InventoryItem, ScanError, ScanResult};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogMeta {
    pub fetched_at: String,
    pub stale: bool,
}

#[derive(Serialize)]
struct Report<'a> {
    version: u32,
    catalog: &'a CatalogMeta,
    items: &'a [InventoryItem],
    errors: &'a [ScanError],
}

/// `JSON.stringify(report, null, 2)` plus a trailing newline.
pub fn to_pretty_json<T: Serialize>(v: &T) -> String {
    let mut s = serde_json::to_string_pretty(v).expect("report serialises");
    s.push('\n');
    s
}

pub fn format_json(result: &ScanResult, meta: &CatalogMeta) -> String {
    to_pretty_json(&Report {
        version: 1,
        catalog: meta,
        items: &result.items,
        errors: &result.errors,
    })
}
