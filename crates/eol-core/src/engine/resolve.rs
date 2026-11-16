//! Source precedence: per product and directory, a lockfile beats a version file beats a range.

use std::collections::HashMap;

use crate::catalog::eco_str;
use crate::detectors::util::dir_of;
use crate::detectors::Finding;
use crate::types::Source;

fn rank(s: Source) -> Option<u8> {
    match s {
        Source::Lock => Some(3),
        Source::Versionfile => Some(2),
        Source::Range => Some(1),
        _ => None,
    }
}

/// `${product ?? `${ecosystem}:${name}`}\0${dirname(file)}`
fn key(f: &Finding) -> String {
    let p = match &f.product {
        Some(p) => p.clone(),
        None => format!("{}:{}", eco_str(f.ecosystem), f.name),
    };
    format!("{p}\0{}", dir_of(&f.file))
}

/// Per (product, directory): keep only the top-ranked of lock > versionfile > range. Other sources
/// are always kept. Order is preserved.
pub fn resolve_precedence(findings: Vec<Finding>) -> Vec<Finding> {
    let mut best: HashMap<String, u8> = HashMap::new();
    for f in &findings {
        if let Some(r) = rank(f.source) {
            let b = best.entry(key(f)).or_insert(0);
            *b = (*b).max(r);
        }
    }
    findings
        .into_iter()
        .filter(|f| rank(f.source).is_none_or(|r| best.get(&key(f)) == Some(&r)))
        .collect()
}
