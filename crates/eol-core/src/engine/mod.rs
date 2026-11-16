//! The scan engine: ports of `packages/core/src/engine/*`. All file access goes through a
//! [`crate::host::Host`].

mod collect;
mod inline_ignore;
mod resolve;
mod scan;

use std::cmp::Ordering;

pub use crate::detectors::{default_registry, Registry};
pub use collect::{collect_files, exclude_patterns, Collected};
pub use inline_ignore::has_inline_ignore;
pub use resolve::resolve_precedence;
pub use scan::{
    scan, scan_with, IgnoredBy, InventoryItem, LatestCycle, Matched, ScanError, ScanOptions,
    ScanResult, MAX_FILE_BYTES,
};

/// JS `a < b` string order (UTF-16 code units), as used by `Array.prototype.sort` and `scan.ts`.
pub(crate) fn js_cmp(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.cmp(b);
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_cmp_is_utf16_order() {
        assert_eq!(js_cmp("a", "b"), Ordering::Less);
        assert_eq!(js_cmp("\u{1F600}", "\u{FF61}"), Ordering::Less);
        assert_eq!("\u{1F600}".cmp("\u{FF61}"), Ordering::Greater);
        assert_eq!(js_cmp("x", "x"), Ordering::Equal);
    }
}
