//! The directory walk behind every filesystem [`crate::host::Host::list_files`], over two
//! primitives ([`DirFs`]) that the native CLI and the WASM host each implement: [`ListPlan`]
//! decides what to walk, prune and report; symlinked directories are followed unless they loop back
//! to an ancestor; unreadable directories and broken links are skipped silently. The walk is
//! iterative, so a deep tree cannot overflow the small WASM stack.

use crate::host::ListPlan;

/// One directory entry, with symlinks already resolved by the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
    /// A symlink to a directory (followed after a loop check).
    LinkDir,
}

/// The filesystem primitives a walk needs.
pub trait DirFs {
    /// Entries of `dir` (names only). Entries that are neither files nor directories (after
    /// following symlinks), and broken links, are left out.
    fn read_dir(&self, dir: &str) -> Result<Vec<(String, Kind)>, String>;
    /// Canonical path (`fs.realpathSync`).
    fn real_path(&self, path: &str) -> Result<String, String>;
}

struct Frame {
    /// `{base}rel` without a trailing slash (`""` for the walk root when the base is `""`).
    path: String,
    /// What to hand `read_dir` (`"."` for an empty base).
    fs_path: String,
    /// Resolved lazily, only when a symlinked descendant needs a loop check.
    real: Option<String>,
    depth: usize,
}

/// Every file under the plan's bases that the plan wants, in walk order.
pub fn list_files(fs: &dyn DirFs, globs: &[String]) -> Vec<String> {
    let plan = ListPlan::new(globs);
    let mut out = Vec::new();
    for base in &plan.bases {
        let root_fs = if base.is_empty() {
            ".".to_string()
        } else {
            base.clone()
        };
        // `stack` is the DFS frontier; `chain` holds the current directory and its ancestors.
        let mut stack = vec![Frame {
            path: base.trim_end_matches('/').to_string(),
            fs_path: root_fs,
            real: None,
            depth: 0,
        }];
        let mut chain: Vec<Frame> = Vec::new();
        while let Some(dir) = stack.pop() {
            while chain.last().is_some_and(|a| a.depth >= dir.depth) {
                chain.pop();
            }
            let Ok(entries) = fs.read_dir(&dir.fs_path) else {
                continue;
            };
            let join = |name: &str| {
                if dir.depth == 0 {
                    format!("{base}{name}")
                } else {
                    format!("{}/{name}", dir.path)
                }
            };
            let fs_join = |name: &str| format!("{}/{name}", dir.fs_path.trim_end_matches('/'));
            let mut subdirs = Vec::new();
            for (name, kind) in entries {
                let p = join(&name);
                match kind {
                    Kind::File => {
                        if plan.wants_file(&p) {
                            out.push(p);
                        }
                    }
                    Kind::Dir | Kind::LinkDir => {
                        if plan.prune_dir(&p) {
                            continue;
                        }
                        let fs_path = fs_join(&name);
                        let real = if kind == Kind::LinkDir {
                            let Ok(real) = fs.real_path(&fs_path) else {
                                continue;
                            };
                            if loops(fs, &mut chain, &dir, &real) {
                                continue;
                            }
                            Some(real)
                        } else {
                            None
                        };
                        subdirs.push(Frame {
                            path: p,
                            fs_path,
                            real,
                            depth: dir.depth + 1,
                        });
                    }
                }
            }
            chain.push(dir);
            // Reversed so the first entry is walked first (like walkdir, files before deeper dirs
            // do not matter: the engine sorts).
            stack.extend(subdirs.into_iter().rev());
        }
    }
    out
}

/// Whether `real` is the current directory or one of its ancestors (a symlink loop).
fn loops(fs: &dyn DirFs, chain: &mut [Frame], cur: &Frame, real: &str) -> bool {
    let resolve = |f: &Frame| f.real.clone().or_else(|| fs.real_path(&f.fs_path).ok());
    if resolve(cur).as_deref() == Some(real) {
        return true;
    }
    for a in chain.iter_mut() {
        if a.real.is_none() {
            a.real = resolve(a);
        }
        if a.real.as_deref() == Some(real) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// Paths map to entries; `link` maps a symlinked dir path to its target.
    #[derive(Default)]
    struct Fake {
        dirs: BTreeMap<String, Vec<(String, Kind)>>,
        links: BTreeMap<String, String>,
    }

    impl Fake {
        fn dir(mut self, path: &str, entries: &[(&str, Kind)]) -> Self {
            self.dirs.insert(
                path.into(),
                entries
                    .iter()
                    .map(|(n, k)| (n.to_string(), k.clone()))
                    .collect(),
            );
            self
        }
        fn link(mut self, path: &str, target: &str) -> Self {
            self.links.insert(path.into(), target.into());
            self
        }
        fn resolve(&self, path: &str) -> String {
            // Like the OS: a trailing slash is ignored; linked prefixes resolve.
            let path = if path.len() > 1 {
                path.trim_end_matches('/')
            } else {
                path
            };
            for (l, t) in self.links.iter().rev() {
                if path == l {
                    return t.clone();
                }
                if let Some(rest) = path.strip_prefix(&format!("{l}/")) {
                    return self.resolve(&format!("{t}/{rest}"));
                }
            }
            path.to_string()
        }
    }

    impl DirFs for Fake {
        fn read_dir(&self, dir: &str) -> Result<Vec<(String, Kind)>, String> {
            self.dirs
                .get(&self.resolve(dir))
                .cloned()
                .ok_or_else(|| format!("ENOENT: no such file or directory, scandir '{dir}'"))
        }
        fn real_path(&self, path: &str) -> Result<String, String> {
            Ok(self.resolve(path))
        }
    }

    fn g(globs: &[&str]) -> Vec<String> {
        globs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn walks_prunes_and_echoes_the_root() {
        use Kind::*;
        let fs = Fake::default()
            .dir(
                "/r",
                &[
                    (".nvmrc", File),
                    ("a", Dir),
                    ("node_modules", Dir),
                    ("x.txt", File),
                ],
            )
            .dir("/r/a", &[(".nvmrc", File), ("b", Dir)])
            .dir("/r/a/b", &[(".nvmrc", File)])
            .dir("/r/node_modules", &[(".nvmrc", File)]);
        let mut got = list_files(&fs, &g(&["/r/**/.nvmrc", "!/r/**/node_modules/**"]));
        got.sort();
        assert_eq!(got, ["/r/.nvmrc", "/r/a/.nvmrc", "/r/a/b/.nvmrc"]);
    }

    #[test]
    fn missing_root_and_unreadable_dirs_are_skipped() {
        use Kind::*;
        let fs = Fake::default().dir("/r", &[("gone", Dir), (".nvmrc", File)]);
        assert_eq!(list_files(&fs, &g(&["/r/**/.nvmrc"])), ["/r/.nvmrc"]);
        assert!(list_files(&fs, &g(&["/nope/**/.nvmrc"])).is_empty());
    }

    #[test]
    fn follows_symlinked_dirs_but_not_loops() {
        use Kind::*;
        let fs = Fake::default()
            .dir("/r", &[("a", Dir), ("ext", LinkDir)])
            .dir("/r/a", &[("up", LinkDir), (".nvmrc", File)])
            .dir("/o", &[(".nvmrc", File), ("self", LinkDir)])
            .link("/r/a/up", "/r")
            .link("/r/ext", "/o")
            .link("/o/self", "/o");
        let mut got = list_files(&fs, &g(&["/r/**/.nvmrc"]));
        got.sort();
        assert_eq!(got, ["/r/a/.nvmrc", "/r/ext/.nvmrc"]);
    }

    #[test]
    fn empty_base_walks_the_current_directory() {
        use Kind::*;
        let fs = Fake::default()
            .dir(".", &[("a", Dir)])
            .dir("./a", &[(".nvmrc", File)]);
        assert_eq!(list_files(&fs, &g(&["**/.nvmrc"])), ["a/.nvmrc"]);
    }

    #[test]
    fn a_very_deep_tree_does_not_recurse() {
        let mut fs = Fake::default();
        let mut p = "/r".to_string();
        for _ in 0..5_000 {
            fs.dirs.insert(p.clone(), vec![("d".into(), Kind::Dir)]);
            p.push_str("/d");
        }
        fs.dirs
            .insert(p.clone(), vec![(".nvmrc".into(), Kind::File)]);
        let got = std::thread::Builder::new()
            .stack_size(256 * 1024)
            .spawn(move || list_files(&fs, &g(&["/r/**/.nvmrc"])))
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(got, [format!("{p}/.nvmrc")]);
    }
}
