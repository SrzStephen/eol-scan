//! Port of `engine/collect.ts`: which files to scan, and which detectors handle each.
//!
//! Paths are handled lexically (no filesystem, no current directory): see [`Root`].

use std::collections::HashSet;

use super::{js_cmp, ScanError};
use crate::config::{Config, DEFAULT_EXCLUDES};
use crate::detectors::Registry;
use crate::glob::PathMatcher;
use crate::host::{self_and_ancestors, Host};

/// A file to scan and the indices (into [`Registry::detectors`]) of the detectors that handle it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Collected {
    pub path: String,
    pub detectors: Vec<usize>,
}

/// `p.replace(/\\/g, '/').replace(/^\.\//, '')`
fn norm(p: &str) -> String {
    let p = p.replace('\\', "/");
    match p.strip_prefix("./") {
        Some(r) => r.to_string(),
        None => p,
    }
}

/// The detector id whose globs `config.include` extends.
const INCLUDE_DETECTOR: &str = "yaml-images";

/// `[...new Set([...DEFAULT_EXCLUDES, ...config.exclude])]`
pub fn exclude_patterns(config: &Config) -> Vec<String> {
    let mut seen = HashSet::new();
    DEFAULT_EXCLUDES
        .iter()
        .map(|s| s.to_string())
        .chain(config.exclude.iter().cloned())
        .filter(|p| seen.insert(p.clone()))
        .collect()
}

/// Leading `/` (POSIX), `X:/` (Windows drive) or `//server/share/` (Windows UNC, `\\` already
/// turned into `/`) of an absolute `/`-separated path, else `""`. The UNC prefix ends after the
/// share's `/`, or is the whole path when there is nothing after the share (or no share), so
/// `..` never climbs above the share and the root round-trips. `///x` is still POSIX `/x`.
fn abs_prefix(p: &str) -> &str {
    let b = p.as_bytes();
    if b.len() > 2 && b[0] == b'/' && b[1] == b'/' && b[2] != b'/' {
        let server_end = p[2..].find('/').map_or(p.len(), |i| 2 + i);
        if server_end == p.len() {
            return p;
        }
        let share_end = p[server_end + 1..]
            .find('/')
            .map_or(p.len(), |i| server_end + 1 + i);
        &p[..(share_end + 1).min(p.len())]
    } else if b.first() == Some(&b'/') {
        "/"
    } else if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/' {
        &p[..3]
    } else {
        ""
    }
}

/// Lexical `path.normalize` on a `/`-separated path: drops `.` and empty segments, folds `..`
/// (never above an absolute root). A relative path that normalises to nothing is `""`.
fn normalize(p: &str) -> String {
    let p = p.replace('\\', "/");
    let prefix = abs_prefix(&p).to_string();
    let mut out: Vec<&str> = Vec::new();
    for seg in p[prefix.len()..].split('/') {
        match seg {
            "" | "." => {}
            ".." => match out.last() {
                Some(&l) if l != ".." => {
                    out.pop();
                }
                _ if !prefix.is_empty() => {}
                _ => out.push(".."),
            },
            s => out.push(s),
        }
    }
    format!("{prefix}{}", out.join("/"))
}

/// The scan root, normalised. `""` means the host's own relative base (TS: the process cwd).
#[derive(Debug, Clone)]
pub(crate) struct Root(String);

impl Root {
    pub(crate) fn new(root: &str) -> Root {
        Root(normalize(root))
    }

    fn is_absolute(&self) -> bool {
        !abs_prefix(&self.0).is_empty()
    }

    /// `{root}/` (or `""`, or the root itself when it already ends in `/`).
    fn dir_prefix(&self) -> String {
        if self.0.is_empty() || self.0.ends_with('/') {
            self.0.clone()
        } else {
            format!("{}/", self.0)
        }
    }

    /// TS `join(root, rel)` for a root-relative `rel`.
    pub(crate) fn join(&self, rel: &str) -> String {
        format!("{}{rel}", self.dir_prefix())
    }

    /// TS `relative(root, resolve(root, f))`; `None` when the result is outside the root.
    /// An absolute `f` under a relative root cannot be resolved without a cwd and counts as outside.
    fn relative(&self, f: &str) -> Option<String> {
        let f = f.replace('\\', "/");
        let resolved = if abs_prefix(&f).is_empty() {
            normalize(&self.join(&f))
        } else if self.is_absolute() {
            normalize(&f)
        } else {
            return None;
        };
        if resolved == self.0 {
            return Some(String::new());
        }
        let rel = if self.0.is_empty() {
            resolved.as_str()
        } else {
            resolved.strip_prefix(&self.dir_prefix())?
        };
        if rel == ".." || rel.starts_with("../") || !abs_prefix(rel).is_empty() {
            return None;
        }
        Some(rel.to_string())
    }

    /// A host path from `list_files` back to root-relative form.
    fn strip(&self, p: &str) -> Option<String> {
        let p = p.replace('\\', "/");
        let rel = if self.0.is_empty() {
            p.strip_prefix("./").unwrap_or(&p)
        } else {
            p.strip_prefix(&self.dir_prefix())?
        };
        (!rel.is_empty()).then(|| rel.to_string())
    }

    /// The root as a literal glob prefix (`{escaped root}/`).
    fn glob_prefix(&self) -> String {
        globset::escape(&self.dir_prefix())
    }
}

/// The files to scan under `root`, sorted (JS string order), each with its detectors. With `files`,
/// only those (resolved against `root`; ones outside it become a [`ScanError`]); otherwise every
/// file the host lists for the detectors' globs. Default and configured excludes apply either way.
pub fn collect_files(
    host: &dyn Host,
    root: &str,
    registry: &Registry,
    config: &Config,
    files: Option<&[String]>,
    errors: &mut Vec<ScanError>,
) -> Vec<Collected> {
    let root = Root::new(root);
    let include: Vec<String> = config.include.iter().map(|g| norm(g)).collect();
    let include_matcher = PathMatcher::new(&include);
    let detectors = registry.detectors();
    let assign = |path: &str| -> Vec<usize> {
        (0..detectors.len())
            .filter(|&i| {
                registry.matches(i, path)
                    || (detectors[i].id() == INCLUDE_DETECTOR && include_matcher.is_match(path))
            })
            .collect()
    };
    let exclude: Vec<String> = exclude_patterns(config).iter().map(|g| norm(g)).collect();
    let is_excluded = PathMatcher::new(&exclude);

    let paths: Vec<String> = match files {
        Some(files) => {
            let mut rel = Vec::new();
            for f in files {
                match root.relative(f) {
                    Some(r) => rel.push(r),
                    None => errors.push(ScanError {
                        file: f.clone(),
                        message: "Path is outside the scan root".into(),
                    }),
                }
            }
            rel.into_iter()
                .filter(|p| !is_excluded.is_match(p))
                .collect()
        }
        None => {
            let mut seen = HashSet::new();
            let patterns: Vec<String> = detectors
                .iter()
                .flat_map(|d| {
                    let extra = if d.id() == INCLUDE_DETECTOR {
                        include.as_slice()
                    } else {
                        &[]
                    };
                    d.globs()
                        .iter()
                        .map(|g| norm(g))
                        .chain(extra.iter().cloned())
                })
                .filter(|p| seen.insert(p.clone()))
                .collect();
            if patterns.is_empty() {
                vec![]
            } else {
                let prefix = root.glob_prefix();
                let globs: Vec<String> = patterns
                    .iter()
                    .map(|p| format!("{prefix}{p}"))
                    .chain(exclude.iter().map(|e| format!("!{prefix}{e}")))
                    .collect();
                match host.list_files(&globs) {
                    Ok(listed) => listed
                        .iter()
                        .filter_map(|p| root.strip(p))
                        // tinyglobby `ignore` prunes excluded directories as well as files.
                        .filter(|p| !self_and_ancestors(p).any(|a| is_excluded.is_match(a)))
                        .collect(),
                    Err(e) => {
                        errors.push(ScanError {
                            file: root.0.clone(),
                            message: format!("Could not list files: {e}"),
                        });
                        vec![]
                    }
                }
            }
        }
    };

    let mut seen = HashSet::new();
    let mut unique: Vec<String> = paths
        .into_iter()
        .filter(|p| seen.insert(p.clone()))
        .collect();
    unique.sort_by(|a, b| js_cmp(a, b));
    unique
        .into_iter()
        .filter_map(|path| {
            let ds = assign(&path);
            (!ds.is_empty()).then_some(Collected {
                path,
                detectors: ds,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_is_lexical() {
        assert_eq!(normalize("/a/./b/../c/"), "/a/c");
        assert_eq!(normalize("/../a"), "/a");
        assert_eq!(normalize("a/../../b"), "../b");
        assert_eq!(normalize("."), "");
        assert_eq!(normalize("C:\\x\\..\\y"), "C:/y");
        assert_eq!(normalize("/"), "/");
    }

    #[test]
    fn relative_to_root() {
        let r = Root::new("/repo/");
        assert_eq!(r.relative("a/b").as_deref(), Some("a/b"));
        assert_eq!(r.relative("/repo/a").as_deref(), Some("a"));
        assert_eq!(r.relative("/repo").as_deref(), Some(""));
        assert_eq!(r.relative("/repox/a"), None);
        assert_eq!(r.relative("../repo/a").as_deref(), Some("a"));
        assert_eq!(r.relative("../x"), None);
        assert_eq!(Root::new("/").relative("/a").as_deref(), Some("a"));
        assert_eq!(
            Root::new("C:\\w").relative("C:\\w\\a").as_deref(),
            Some("a")
        );
        assert_eq!(Root::new("rel").relative("/abs"), None);
        assert_eq!(Root::new("").relative("..").as_deref(), None);
        assert_eq!(Root::new("").relative("./a").as_deref(), Some("a"));
    }

    #[test]
    fn join_and_strip() {
        assert_eq!(Root::new("/r").join("a"), "/r/a");
        assert_eq!(Root::new("/").join("a"), "/a");
        assert_eq!(Root::new(".").join("a"), "a");
        assert_eq!(Root::new("/r").strip("/r/a").as_deref(), Some("a"));
        assert_eq!(Root::new("/r").strip("/rx/a"), None);
        assert_eq!(Root::new("").strip("./a").as_deref(), Some("a"));
        assert_eq!(Root::new("/w/[a]*").glob_prefix(), "/w/[[]a[]][*]/");
    }

    #[test]
    fn unc_roots_round_trip() {
        assert_eq!(normalize("//server/share"), "//server/share");
        assert_eq!(
            normalize("\\\\server\\share\\a\\.\\b"),
            "//server/share/a/b"
        );
        assert_eq!(normalize("//server/share/a/../.."), "//server/share/");
        assert_eq!(normalize("//server/share/../../x"), "//server/share/x");
        assert_eq!(normalize("//server"), "//server");
        let r = Root::new("\\\\server\\share");
        assert!(r.is_absolute());
        assert_eq!(r.join("a"), "//server/share/a");
        assert_eq!(
            r.relative("\\\\server\\share\\a\\b").as_deref(),
            Some("a/b")
        );
        assert_eq!(r.relative("//server/share").as_deref(), Some(""));
        assert_eq!(r.relative("//server/other/a"), None);
        // `..` cannot climb above the share (as Node's win32 `resolve`).
        assert_eq!(r.relative("../other/a").as_deref(), Some("other/a"));
        assert_eq!(r.strip("//server/share/a").as_deref(), Some("a"));
        let r = Root::new("//server/share/repo");
        assert_eq!(r.relative("a").as_deref(), Some("a"));
        assert_eq!(r.join("a"), "//server/share/repo/a");
        // Ordinary absolute paths are unchanged: a triple slash is still POSIX root.
        assert_eq!(normalize("///a/b"), "/a/b");
        assert_eq!(normalize("/a//b"), "/a/b");
    }

    #[test]
    fn exclude_patterns_dedupe_in_order() {
        let mut c = crate::config::default_config();
        c.exclude = vec!["x/**".into(), "**/dist/**".into(), "x/**".into()];
        let e = exclude_patterns(&c);
        assert_eq!(e.len(), DEFAULT_EXCLUDES.len() + 1);
        assert_eq!(e.last().map(String::as_str), Some("x/**"));
    }
}
