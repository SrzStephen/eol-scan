//! Path globs with one set of semantics everywhere (detector globs, include/exclude, `ignore.file`,
//! host walks): `globset` syntax, `*` and `?` never cross `/`, and dotfiles match (picomatch
//! `{ dot: true }`). An invalid glob never matches.

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

/// A compiled list of globs; a path matches when any of them does.
#[derive(Debug, Clone)]
pub struct PathMatcher(GlobSet);

impl PathMatcher {
    pub fn new<S: AsRef<str>>(globs: &[S]) -> PathMatcher {
        let mut b = GlobSetBuilder::new();
        for g in globs {
            if let Ok(g) = GlobBuilder::new(g.as_ref()).literal_separator(true).build() {
                b.add(g);
            }
        }
        PathMatcher(b.build().unwrap_or_else(|_| GlobSet::empty()))
    }

    pub fn is_match(&self, path: &str) -> bool {
        self.0.is_match(path)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn star_stops_at_slash_dotfiles_match_invalid_never_matches() {
        let m = PathMatcher::new(&["*.yml", "**/.nvmrc", "[bad"]);
        assert!(m.is_match("a.yml"));
        assert!(!m.is_match("d/a.yml"));
        assert!(m.is_match(".nvmrc"));
        assert!(m.is_match("x/y/.nvmrc"));
        assert!(!m.is_match("[bad"));
        assert!(PathMatcher::new(&["[bad"]).is_empty());
    }
}
