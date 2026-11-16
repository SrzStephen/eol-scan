//! The seam between the pure core and the outside world. `eol-core` performs no I/O itself:
//! the CLI supplies a native [`Host`], the extension a WASM one.

use std::collections::BTreeMap;

use globset::{GlobBuilder, GlobMatcher, GlobSet, GlobSetBuilder};

use crate::net_error::NetError;

/// HTTP headers as `(name, value)` pairs, in order.
pub type Headers = Vec<(String, String)>;

/// A completed HTTP exchange (any status; non-2xx is not an error at this level).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub headers: Headers,
    pub body: String,
}

impl Response {
    /// First header named `name` (ASCII case-insensitive), like `Headers.get`.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Wall-clock time as milliseconds since the Unix epoch (JS `Date.now()`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct Timestamp(pub i64);

/// Why a host operation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostError {
    /// The request did not complete (DNS, TLS, proxy, ...).
    Net(NetError),
    /// A file could not be read or a directory could not be listed.
    Io(String),
    /// [`Host::read_file`] refused a file over [`crate::engine::MAX_FILE_BYTES`] without reading it.
    TooLarge { path: String },
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostError::Net(e) => e.fmt(f),
            HostError::Io(m) => f.write_str(m),
            HostError::TooLarge { path } => write!(f, "EFBIG: file too large, open '{path}'"),
        }
    }
}

impl std::error::Error for HostError {}

impl From<NetError> for HostError {
    fn from(e: NetError) -> Self {
        HostError::Net(e)
    }
}

pub type Result<T> = std::result::Result<T, HostError>;

/// Everything external the engine needs.
///
/// Path contract (the engine is the only caller):
/// - `read_file(path)`: `path` is the scan root joined with a `/`-separated relative path
///   (`{root}/{rel}`, or just `rel` when the root is `""` or `"."`). The host decodes bytes as UTF-8,
///   replacing invalid sequences (as Node's `readFileSync(p, 'utf8')` does). A file larger than
///   [`crate::engine::MAX_FILE_BYTES`] on disk should be refused, unread, with
///   [`HostError::TooLarge`] (the scan reports it as too large), so a huge file never crosses into
///   the engine.
/// - `list_files(globs)`: every *file* matching at least one positive glob and none of the
///   `!`-prefixed ones. Globs use `globset` syntax with `*` not crossing `/` and dotfiles matched
///   (picomatch `{ dot: true }`). Each glob is prefixed with the scan root (glob-escaped with
///   [`globset::escape`]) and `/`, so a host needs no notion of a root; returned paths must have the
///   same `{root}/...` form, with `/` separators. Negated globs are the scan's excludes: a host
///   should prune a directory whose path matches one (tinyglobby `ignore`). The engine re-applies
///   both filters, so a host that over-reports is still correct, just slower.
pub trait Host {
    fn fetch(&self, url: &str, headers: &Headers) -> Result<Response>;
    fn read_file(&self, path: &str) -> Result<String>;
    fn list_files(&self, globs: &[String]) -> Result<Vec<String>>;
    fn now(&self) -> Timestamp;
}

/// Compile one glob with the engine's semantics (`*` stops at `/`); `None` when invalid.
pub(crate) fn glob(pattern: &str) -> Option<GlobMatcher> {
    GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .ok()
        .map(|g| g.compile_matcher())
}

/// How a filesystem host answers [`Host::list_files`]: which directories to walk, which to prune
/// and which files to report. Shared by the native CLI host and the WASM host so both walk alike.
pub struct ListPlan {
    pos: GlobSet,
    neg: GlobSet,
    /// Literal base directories of the positive globs (`{root}/`), none inside another.
    pub bases: Vec<String>,
}

impl ListPlan {
    pub fn new(globs: &[String]) -> ListPlan {
        let (neg, pos): (Vec<&str>, Vec<&str>) = globs
            .iter()
            .map(String::as_str)
            .partition(|g| g.starts_with('!'));
        let neg: Vec<&str> = neg.iter().map(|g| &g[1..]).collect();
        let mut bases: Vec<String> = pos.iter().map(|g| literal_base(g)).collect();
        bases.sort();
        bases.dedup();
        // A base inside another base is covered by the outer walk.
        let outer: Vec<String> = bases
            .iter()
            .filter(|b| !bases.iter().any(|o| o != *b && b.starts_with(o.as_str())))
            .cloned()
            .collect();
        ListPlan {
            pos: glob_set(&pos),
            neg: glob_set(&neg),
            bases: outer,
        }
    }

    /// A directory (`{base}rel`) whose subtree is excluded.
    pub fn prune_dir(&self, path: &str) -> bool {
        self.neg.is_match(path) || self.neg.is_match(format!("{path}/"))
    }

    /// A file (`{base}rel`) to report.
    pub fn wants_file(&self, path: &str) -> bool {
        self.pos.is_match(path) && !self.neg.is_match(path)
    }
}

/// The literal directory prefix of a glob the engine built (`{escaped root}/pattern`): everything
/// before the first unescaped metacharacter, cut back to the last `/`. `globset::escape` writes
/// metacharacters as one-character classes (`[*]`), which are unescaped here.
pub fn literal_base(glob: &str) -> String {
    let b: Vec<char> = glob.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            '[' if i + 2 < b.len() && b[i + 2] == ']' => {
                out.push(b[i + 1]);
                i += 3;
            }
            '*' | '?' | '[' | ']' | '{' | '}' | '\\' => break,
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    match out.rfind('/') {
        Some(j) => out[..=j].to_string(),
        None => String::new(),
    }
}

fn glob_set(globs: &[&str]) -> GlobSet {
    let mut b = GlobSetBuilder::new();
    for g in globs {
        if let Ok(g) = GlobBuilder::new(g).literal_separator(true).build() {
            b.add(g);
        }
    }
    b.build().unwrap_or_else(|_| GlobSet::empty())
}

/// `path` and each of its ancestor directories (`a/b/c` -> `a/b/c`, `a/b`, `a`).
pub(crate) fn self_and_ancestors(path: &str) -> impl Iterator<Item = &str> {
    let mut next = Some(path);
    std::iter::from_fn(move || {
        let cur = next?;
        next = cur.rfind('/').map(|i| &cur[..i]).filter(|s| !s.is_empty());
        Some(cur)
    })
}

/// A [`Host`] over an in-memory file map, for tests and embedders. No network: `fetch` answers
/// from [`MemoryHost::add_response`] or fails.
#[derive(Debug, Clone, Default)]
pub struct MemoryHost {
    /// `None` marks a file that exists but cannot be read.
    files: BTreeMap<String, Option<String>>,
    responses: BTreeMap<String, Result<Response>>,
    pub now: Timestamp,
}

impl MemoryHost {
    pub fn new() -> MemoryHost {
        MemoryHost::default()
    }

    /// Add or replace a file.
    pub fn add_file(&mut self, path: &str, text: &str) {
        self.files.insert(path.to_string(), Some(text.to_string()));
    }

    /// A file that is listed but whose read fails.
    pub fn add_unreadable(&mut self, path: &str) {
        self.files.insert(path.to_string(), None);
    }

    pub fn add_response(&mut self, url: &str, response: Result<Response>) {
        self.responses.insert(url.to_string(), response);
    }
}

impl Host for MemoryHost {
    fn fetch(&self, url: &str, _headers: &Headers) -> Result<Response> {
        self.responses.get(url).cloned().unwrap_or_else(|| {
            Err(HostError::Net(NetError {
                message: format!("no response for {url}"),
                ..NetError::default()
            }))
        })
    }

    fn read_file(&self, path: &str) -> Result<String> {
        match self.files.get(path) {
            Some(Some(t)) => Ok(t.clone()),
            Some(None) => Err(HostError::Io(format!(
                "EACCES: permission denied, open '{path}'"
            ))),
            None => Err(HostError::Io(format!(
                "ENOENT: no such file or directory, open '{path}'"
            ))),
        }
    }

    fn list_files(&self, globs: &[String]) -> Result<Vec<String>> {
        let mut pos = Vec::new();
        let mut neg = Vec::new();
        for g in globs {
            match g.strip_prefix('!') {
                Some(n) => neg.extend(glob(n)),
                None => pos.extend(glob(g)),
            }
        }
        Ok(self
            .files
            .keys()
            .filter(|p| pos.iter().any(|m| m.is_match(p.as_str())))
            .filter(|p| !self_and_ancestors(p).any(|a| neg.iter().any(|m| m.is_match(a))))
            .cloned()
            .collect())
    }

    fn now(&self) -> Timestamp {
        self.now
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_base_unescapes_globset_escapes() {
        assert_eq!(literal_base("/r/**/.nvmrc"), "/r/");
        assert_eq!(
            literal_base(&format!("{}**/x", globset::escape("/w/[a]*/"))),
            "/w/[a]*/"
        );
        assert_eq!(literal_base("C:/w/x/*.yml"), "C:/w/x/");
        assert_eq!(literal_base("**/x"), "");
    }

    #[test]
    fn list_plan_bases_prune_and_match() {
        let p = ListPlan::new(&[
            "/r/**/.nvmrc".into(),
            "/r/a/**/*.yml".into(),
            "/s/x".into(),
            "!/r/**/node_modules/**".into(),
        ]);
        assert_eq!(p.bases, ["/r/", "/s/"]);
        assert!(p.prune_dir("/r/node_modules"));
        assert!(!p.prune_dir("/r/src"));
        assert!(p.wants_file("/r/a/b/.nvmrc"));
        assert!(!p.wants_file("/r/node_modules/.nvmrc"));
        assert!(!p.wants_file("/r/a/b/x.json"));
    }

    #[test]
    fn ancestors() {
        let v: Vec<_> = self_and_ancestors("a/b/c").collect();
        assert_eq!(v, ["a/b/c", "a/b", "a"]);
        let v: Vec<_> = self_and_ancestors("/r/x").collect();
        assert_eq!(v, ["/r/x", "/r"]);
        let v: Vec<_> = self_and_ancestors("x").collect();
        assert_eq!(v, ["x"]);
    }

    #[test]
    fn memory_host_lists_reads_and_fetches() {
        let mut h = MemoryHost::new();
        h.add_file("/r/a/.nvmrc", "16");
        h.add_file("/r/node_modules/b/.nvmrc", "14");
        h.add_unreadable("/r/c/.nvmrc");
        let l = h
            .list_files(&["/r/**/.nvmrc".into(), "!/r/**/node_modules/**".into()])
            .unwrap();
        assert_eq!(l, ["/r/a/.nvmrc", "/r/c/.nvmrc"]);
        assert_eq!(h.read_file("/r/a/.nvmrc").unwrap(), "16");
        assert!(h.read_file("/r/c/.nvmrc").is_err());
        assert!(h.read_file("/nope").is_err());
        let ok = Response {
            status: 200,
            headers: vec![("ETag".into(), "\"x\"".into())],
            body: "{}".into(),
        };
        h.add_response("https://x/", Ok(ok.clone()));
        assert_eq!(h.fetch("https://x/", &vec![]).unwrap(), ok);
        assert_eq!(ok.header("etag"), Some("\"x\""));
        assert!(matches!(
            h.fetch("https://y/", &vec![]),
            Err(HostError::Net(_))
        ));
        h.now = Timestamp(5);
        assert_eq!(h.now(), Timestamp(5));
    }
}
