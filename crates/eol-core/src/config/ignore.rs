//! Port of `config/ignore.ts`. Globs follow picomatch `{ dot: true }` for the common cases.

use globset::GlobBuilder;

use super::IgnoreRule;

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
    let build = |p: &str| {
        GlobBuilder::new(p)
            .literal_separator(true)
            .build()
            .map(|g| g.compile_matcher())
    };
    let Ok(m) = build(pattern) else {
        return false;
    };
    if m.is_match(path) {
        return true;
    }
    // picomatch: `dir/**` also matches `dir` itself.
    if let Some(dir) = pattern.strip_suffix("/**") {
        if let Ok(m) = build(dir) {
            return m.is_match(path);
        }
    }
    false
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
