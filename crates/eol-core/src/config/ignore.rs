//! Port of `config/ignore.ts`. Globs follow picomatch `{ dot: true }` for the common cases.

use super::IgnoreRule;
use crate::glob::PathMatcher;

pub struct IgnoreKey<'a> {
    pub product: Option<&'a str>,
    pub cycle: Option<&'a str>,
    pub file: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchedRule {
    pub index: usize,
    pub line: u32,
    pub reason: Option<String>,
}

fn glob_matches(pattern: &str, path: &str) -> bool {
    let pattern = pattern.replace('\\', "/");
    let pattern = pattern.strip_prefix("./").unwrap_or(&pattern);
    // picomatch: `dir/**` also matches `dir` itself.
    let dir_itself = pattern.strip_suffix("/**");
    PathMatcher::new(
        &[Some(pattern), dir_itself]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>(),
    )
    .is_match(path)
}

pub fn match_ignore(
    item: &IgnoreKey<'_>,
    rules: &[IgnoreRule],
    today: &str,
) -> Option<MatchedRule> {
    let file = item.file.replace('\\', "/");
    rules
        .iter()
        .find(|r| {
            if r.until
                .as_deref()
                .is_some_and(|u| !u.is_empty() && today > u)
            {
                return false;
            }
            if r.product.is_some() && r.product.as_deref() != item.product {
                return false;
            }
            if r.cycle.is_some() && r.cycle.as_deref() != item.cycle {
                return false;
            }
            if let Some(p) = &r.file {
                if !glob_matches(p, &file) {
                    return false;
                }
            }
            true
        })
        .map(|r| MatchedRule {
            index: r.index,
            line: r.line,
            reason: r.reason.clone(),
        })
}
