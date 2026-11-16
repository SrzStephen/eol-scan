//! Pure-logic core of eol-scan. No I/O; compiles natively and for wasm32.

pub mod catalog;
pub mod catalog_cache;
pub mod classify;
pub mod config;
pub mod dates;
pub mod detectors;
pub mod engine;
pub mod glob;
pub mod host;
pub mod matcher;
pub mod messages;
pub mod net_error;
pub mod position;
pub mod ranges;
pub mod types;
pub mod walk;
pub mod yaml;
