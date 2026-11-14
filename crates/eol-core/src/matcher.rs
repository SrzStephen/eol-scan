//! Port of `matcher.ts`: map a detected version string to a release cycle of a product.

use crate::types::{Product, Release};

pub fn match_cycle<'a>(
    product: &'a Product,
    version: &str,
    codenames: &[(String, String)],
) -> Option<&'a Release> {
    let v = version.trim().to_lowercase();
    if v.is_empty() {
        return None;
    }
    let releases = &product.releases;

    if let Some(r) = releases.iter().find(|r| r.name.to_lowercase() == v) {
        return Some(r);
    }

    let by_codename = releases.iter().find(|r| {
        r.codename.as_deref().is_some_and(|c| {
            c.split(char::is_whitespace)
                .next()
                .is_some_and(|first| first.to_lowercase() == v)
        })
    });
    if by_codename.is_some() {
        return by_codename;
    }
    if let Some((_, mapped)) = codenames.iter().find(|(k, _)| k.to_lowercase() == v) {
        let mapped = mapped.to_lowercase();
        if let Some(r) = releases.iter().find(|r| r.name.to_lowercase() == mapped) {
            return Some(r);
        }
    }

    let mut best: Option<&Release> = None;
    for r in releases {
        let n = r.name.to_lowercase();
        let boundary = v.len() > n.len() && matches!(v.as_bytes()[n.len()], b'.' | b'-' | b'+');
        if v.starts_with(&n)
            && (v.len() == n.len() || boundary)
            && best.is_none_or(|b| n.len() > b.name.len())
        {
            best = Some(r);
        }
    }
    if best.is_some() {
        return best;
    }

    if v == "latest" || v == "stable" {
        return releases.first();
    }
    if v == "lts" {
        return releases.iter().find(|r| r.is_lts && !r.is_eol);
    }
    let prefix = format!("{v}.");
    releases
        .iter()
        .find(|r| r.name.to_lowercase().starts_with(&prefix))
}
