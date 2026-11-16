//! Nightly alias check (.github/workflows/nightly.yml): verifies every alias target in
//! `data/aliases.json` and every product id hard-coded in the detectors (`DETECTOR_PRODUCTS`) still
//! exists in a live endoflife.date catalog.
//!
//! Usage:
//!   curl -fsSL https://endoflife.date/api/v1/products/full -o catalog.json
//!   cargo run -p eol-core --example check_aliases -- catalog.json
//!
//! Exits 0 when everything resolves, 1 on any problem, 2 when the catalog cannot be read.

use eol_core::catalog::{aliases_json, check_aliases};
use eol_core::detectors::DETECTOR_PRODUCTS;
use eol_core::types::RawCatalogFile;

fn main() {
    let Some(path) = std::env::args().nth(1) else {
        eprintln!("usage: check_aliases <catalog.json>");
        std::process::exit(2);
    };
    let raw: RawCatalogFile = match std::fs::read_to_string(&path)
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(raw) => raw,
        Err(e) => {
            eprintln!("{path}: {e}");
            std::process::exit(2);
        }
    };
    let problems = check_aliases(&raw, &aliases_json(), DETECTOR_PRODUCTS);
    if problems.is_empty() {
        println!("aliases OK");
        return;
    }
    for p in &problems {
        eprintln!("{p}");
    }
    std::process::exit(1);
}
