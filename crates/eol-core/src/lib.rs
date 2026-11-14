//! Pure-logic core of eol-scan. No I/O; compiles natively and for wasm32.

pub mod catalog;
pub mod classify;
pub mod config;
pub mod dates;
pub mod detectors;
pub mod matcher;
pub mod messages;
pub mod position;
pub mod ranges;
pub mod types;
pub mod yaml;
