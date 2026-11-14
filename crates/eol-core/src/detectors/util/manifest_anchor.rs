//! Port of `util/manifest-anchor.ts`: where a locked dependency is declared in a sibling manifest.
//!
//! The TS version re-reads and re-scans the manifest for every lock entry. Here each manifest is
//! indexed once per detector run ([`ManifestAnchors`]) so a lockfile with many entries stays
//! linear. Lookups give the same first-match answers as the TS scans.

use std::collections::HashMap;

use super::json_deps::{entries_of, parse_checked};
use super::line_index::LineIndex;
use super::{js_re, re};
use crate::detectors::types::DetectContext;
use crate::types::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ManifestKind {
    JsonDeps,
    TomlDeps,
    Gemfile,
    Requirements,
}

/// Direct dependencies of a package.json: name to (anchor range of the version string, raw
/// version), first declaration wins (`dependencies` before `devDependencies`).
pub type JsonDeps = HashMap<String, (Range, String)>;

enum Index {
    Json { deps: JsonDeps, workspaces: bool },
    Names(HashMap<String, Range>),
}

/// Reads and indexes sibling manifests lazily; one instance per `detect` call.
pub struct ManifestAnchors<'a> {
    ctx: &'a dyn DetectContext,
    cache: HashMap<(String, ManifestKind), Option<Index>>,
}

/// TS `norm`: lower-case, runs of `-_.` become `-`.
fn norm(n: &str) -> String {
    let lower = n.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut in_run = false;
    for c in lower.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !in_run {
                out.push('-');
            }
            in_run = true;
        } else {
            in_run = false;
            out.push(c);
        }
    }
    out
}

/// (byte offset of the line start, line text without `\r`) for every `\n`-separated line.
fn lines_with_offsets(text: &str) -> impl Iterator<Item = (usize, &str)> {
    let mut offset = 0;
    text.split('\n').map(move |raw| {
        let at = offset;
        offset += raw.len() + 1;
        (at, raw.strip_suffix('\r').unwrap_or(raw))
    })
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')
}

/// Matches of TS `/(["'])([A-Za-z0-9_.-]+)(?=\s*(?:[[<>=!~;@(]|\1))/g` on `line`: (byte offset of
/// the name, name).
fn quoted_names(line: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < line.len() {
        let c = line.as_bytes()[i];
        if c != b'"' && c != b'\'' {
            i += line[i..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        let name_start = i + 1;
        let name_len = line[name_start..]
            .find(|ch: char| !is_name_char(ch))
            .unwrap_or(line.len() - name_start);
        let name_end = name_start + name_len;
        let after = line[name_end..].trim_start_matches(crate::detectors::util::is_js_ws);
        let ok = name_len > 0
            && after.chars().next().is_some_and(|n| {
                matches!(n, '[' | '<' | '>' | '=' | '!' | '~' | ';' | '@' | '(')
                    || n as u32 == c as u32
            });
        if ok {
            out.push((name_start, &line[name_start..name_end]));
            i = name_end;
        } else {
            i += 1;
        }
    }
    out
}

fn toml_index(text: &str) -> HashMap<String, Range> {
    let ix = LineIndex::new(text);
    let mut map: HashMap<String, Range> = HashMap::new();
    let mut section = String::new();
    let header = re!(r"^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$");
    let poetry = js_re(r"^tool\.poetry(\.group\.[^.]+)?\.(dev-)?dependencies$");
    let poetry_key =
        re!(r#"^(\s*)(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|([A-Za-z0-9_.-]+))\s*="#);
    for (off, line) in lines_with_offsets(text) {
        if let Some(h) = header.captures(line) {
            section = h[1].to_string();
            continue;
        }
        if poetry.is_match(&section) {
            if let Some(m) = poetry_key.captures(line) {
                let ws = m[1].len();
                let (quoted, name) = match (m.get(2), m.get(3), m.get(4)) {
                    (Some(n), _, _) | (_, Some(n), _) => (1, n.as_str()),
                    (_, _, Some(n)) => (0, n.as_str()),
                    _ => continue,
                };
                let start = off + ws + quoted;
                map.entry(norm(name))
                    .or_insert_with(|| ix.range(start, start + name.len()));
            }
        } else if section == "project"
            || section == "project.optional-dependencies"
            || section == "dependency-groups"
        {
            for (at, name) in quoted_names(line) {
                map.entry(norm(name))
                    .or_insert_with(|| ix.range(off + at, off + at + name.len()));
            }
        }
    }
    map
}

fn requirements_index(text: &str) -> HashMap<String, Range> {
    let ix = LineIndex::new(text);
    let mut map = HashMap::new();
    let re = re!(r"^(\s*)([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*==");
    for (off, line) in lines_with_offsets(text) {
        if let Some(m) = re.captures(line) {
            let start = off + m[1].len();
            map.entry(norm(&m[2]))
                .or_insert_with(|| ix.range(start, start + m[2].len()));
        }
    }
    map
}

fn gemfile_index(text: &str) -> HashMap<String, Range> {
    let ix = LineIndex::new(text);
    let mut map = HashMap::new();
    let re = re!(r#"^\s*gem\s*\(?\s*(?:"([^"']*)"|'([^"']*)')"#);
    for (off, line) in lines_with_offsets(text) {
        if let Some(m) = re.captures(line) {
            let Some(name) = m.get(1).or_else(|| m.get(2)).map(|n| n.as_str()) else {
                continue;
            };
            // TS: `line.indexOf(name, line.indexOf('gem'))`
            let gem_at = line.find("gem").unwrap_or(0);
            let Some(rel) = line[gem_at..].find(name) else {
                continue;
            };
            let start = off + gem_at + rel;
            map.entry(name.to_string())
                .or_insert_with(|| ix.range(start, start + name.len()));
        }
    }
    map
}

impl<'a> ManifestAnchors<'a> {
    pub fn new(ctx: &'a dyn DetectContext) -> Self {
        ManifestAnchors {
            ctx,
            cache: HashMap::new(),
        }
    }

    fn index(&mut self, path: &str, kind: ManifestKind) -> Option<&Index> {
        let ctx = self.ctx;
        self.cache
            .entry((path.to_string(), kind))
            .or_insert_with(|| {
                let text = ctx.read_file(path)?;
                Some(match kind {
                    ManifestKind::TomlDeps => Index::Names(toml_index(&text)),
                    ManifestKind::Requirements => Index::Names(requirements_index(&text)),
                    ManifestKind::Gemfile => Index::Names(gemfile_index(&text)),
                    ManifestKind::JsonDeps => {
                        // TS `jsonManifestDeps`: unparseable counts as absent.
                        let root = parse_checked(&text).ok()?;
                        let ix = LineIndex::new(&text);
                        let mut deps = JsonDeps::new();
                        for e in entries_of(&root, &["dependencies", "devDependencies"]) {
                            deps.entry(e.name)
                                .or_insert_with(|| (ix.range(e.start, e.end), e.raw));
                        }
                        Index::Json {
                            deps,
                            workspaces: root.get("workspaces").is_some(),
                        }
                    }
                })
            })
            .as_ref()
    }

    /// Dependency entries of a sibling package.json; `None` when absent or unparseable.
    pub fn json_deps(&mut self, manifest: &str) -> Option<&JsonDeps> {
        match self.index(manifest, ManifestKind::JsonDeps)? {
            Index::Json { deps, .. } => Some(deps),
            Index::Names(_) => None,
        }
    }

    /// Like [`Self::json_deps`], but `None` as well for a workspaces root: it lists few of its
    /// members' dependencies, so no direct-dependency filter applies there.
    pub fn direct_deps(&mut self, manifest: &str) -> Option<&JsonDeps> {
        match self.index(manifest, ManifestKind::JsonDeps)? {
            Index::Json {
                deps,
                workspaces: false,
            } => Some(deps),
            _ => None,
        }
    }

    /// Range of the dependency in the manifest (its version string for json-deps, its name
    /// otherwise), or `None` when it is not declared there.
    pub fn anchor(&mut self, manifest: &str, dep: &str, kind: ManifestKind) -> Option<Range> {
        match (kind, self.index(manifest, kind)?) {
            (ManifestKind::JsonDeps, Index::Json { deps, .. }) => deps.get(dep).map(|d| d.0),
            (ManifestKind::TomlDeps | ManifestKind::Requirements, Index::Names(m)) => {
                m.get(&norm(dep)).copied()
            }
            (ManifestKind::Gemfile, Index::Names(m)) => m.get(dep).copied(),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detectors::testutil::files;

    #[test]
    fn toml_anchor_poetry_and_pep621() {
        let ctx = files(&[(
            "pyproject.toml",
            "[project]\ndependencies = [\"Django>=4\", 'my_pkg[x] == 1']\n[tool.poetry.dependencies]\nFlask = \"^2\"\n\"a.b\" = \"1\"\n",
        )]);
        let mut a = ManifestAnchors::new(&ctx);
        let r = a
            .anchor("pyproject.toml", "django", ManifestKind::TomlDeps)
            .unwrap();
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 17, 23)
        );
        assert_eq!(
            a.anchor("pyproject.toml", "my-pkg", ManifestKind::TomlDeps)
                .unwrap()
                .start
                .character,
            30
        );
        assert_eq!(
            a.anchor("pyproject.toml", "flask", ManifestKind::TomlDeps)
                .unwrap()
                .start
                .line,
            3
        );
        assert_eq!(
            a.anchor("pyproject.toml", "a-b", ManifestKind::TomlDeps)
                .unwrap()
                .start
                .character,
            1
        );
        assert!(a
            .anchor("pyproject.toml", "nope", ManifestKind::TomlDeps)
            .is_none());
        assert!(a
            .anchor("missing.toml", "x", ManifestKind::TomlDeps)
            .is_none());
    }

    #[test]
    fn gemfile_and_requirements_anchors_utf16_crlf() {
        let ctx = files(&[
            (
                "Gemfile",
                "# é😀\r\ngem 'rails', '~> 7'\r\n  gem(\"rack\")\r\n",
            ),
            ("requirements.txt", "\u{feff}# x\r\nDjango_X [a]== 1\r\n"),
        ]);
        let mut a = ManifestAnchors::new(&ctx);
        let r = a.anchor("Gemfile", "rails", ManifestKind::Gemfile).unwrap();
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 5, 10)
        );
        let r = a.anchor("Gemfile", "rack", ManifestKind::Gemfile).unwrap();
        assert_eq!((r.start.line, r.start.character), (2, 7));
        let r = a
            .anchor("requirements.txt", "django-x", ManifestKind::Requirements)
            .unwrap();
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 0, 8)
        );
    }

    #[test]
    fn json_anchor_workspaces_and_invalid() {
        let ctx = files(&[
            (
                "a/package.json",
                "{\"dependencies\": {\"x\": \"^1\"}, \"workspaces\": []}",
            ),
            ("b/package.json", "{\"dependencies\": {\"x\": \"^1\",}}"),
        ]);
        let mut a = ManifestAnchors::new(&ctx);
        assert!(a.direct_deps("a/package.json").is_none());
        assert!(a.json_deps("a/package.json").is_some());
        assert!(a.json_deps("b/package.json").is_none());
        let r = a
            .anchor("a/package.json", "x", ManifestKind::JsonDeps)
            .unwrap();
        assert_eq!((r.start.character, r.end.character), (24, 26));
    }
}
