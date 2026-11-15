//! Report formatters: ports of `packages/cli/src/format/*`.

mod colors;
pub mod json;
pub mod sarif;
pub mod table;

pub use json::{format_json, CatalogMeta};
pub use sarif::{format_sarif, SarifOptions, Severities, DEFAULT_SEVERITIES};
pub use table::{format_table, tier_rank, TableOptions};
