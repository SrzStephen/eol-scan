//! Detectors: find version references in source files. Ports of `packages/core/src/detectors/*`.
//!
//! Registry order is part of the contract (it must equal TS `allDetectors`): see [`all_detectors`].

use std::sync::OnceLock;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

pub mod devcontainer;
pub mod dockerfile;
pub mod dotnet_project;
pub mod github_actions;
pub mod gitlab_ci;
pub mod gradle;
pub mod image_ref;
pub mod js_lockfiles;
mod jsonc;
pub mod maven;
pub mod node_manifest;
pub mod nuget_lockfile;
pub mod php_lockfile;
pub mod php_manifest;
pub mod products;
pub mod python_lockfiles;
pub mod python_manifest;
pub mod ruby_lockfile;
pub mod ruby_manifest;
pub mod serverless_sam;
pub mod terraform;
pub mod types;
pub(crate) mod util;
pub mod version_files;
pub mod yaml_images;

pub use products::DETECTOR_PRODUCTS;
pub use types::{
    Anchor, DetectContext, DetectError, DetectResult, Detector, Finding, NoContext, SourceFile,
};

/// Every detector, in the same order as TS `allDetectors` (`detectors/index.ts`).
///
/// TS order: versionFiles, dockerfile, yamlImages (compose, yaml-images), devcontainer, gitlabCi,
/// githubActions, nodeManifest, pythonManifest, rubyManifest, phpManifest, dotnetProject, maven,
/// gradle, jsLockfiles, pythonLockfiles, rubyLockfile, phpLockfile, nugetLockfile, terraform,
/// serverlessSam.
pub fn all_detectors() -> Vec<Box<dyn Detector>> {
    let mut all: Vec<Box<dyn Detector>> = Vec::new();
    all.extend(version_files::detectors());
    all.extend(dockerfile::detectors());
    all.extend(yaml_images::detectors());
    all.extend(devcontainer::detectors());
    all.extend(gitlab_ci::detectors());
    all.extend(github_actions::detectors());
    all.extend(node_manifest::detectors());
    all.extend(python_manifest::detectors());
    all.extend(ruby_manifest::detectors());
    all.extend(php_manifest::detectors());
    all.extend(dotnet_project::detectors());
    all.extend(maven::detectors());
    all.extend(gradle::detectors());
    all.extend(js_lockfiles::detectors());
    all.extend(python_lockfiles::detectors());
    all.extend(ruby_lockfile::detectors());
    all.extend(php_lockfile::detectors());
    all.extend(nuget_lockfile::detectors());
    all.extend(terraform::detectors());
    all.extend(serverless_sam::detectors());
    all
}

/// A compiled path matcher for a glob list (picomatch `{ dot: true }` semantics: `*` does not
/// cross `/`, dotfiles match). Invalid globs never match.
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

/// Detectors with their path globs compiled once.
pub struct Registry {
    detectors: Vec<Box<dyn Detector>>,
    matchers: Vec<PathMatcher>,
}

impl Registry {
    pub fn new(detectors: Vec<Box<dyn Detector>>) -> Registry {
        let matchers = detectors
            .iter()
            .map(|d| PathMatcher::new(d.globs()))
            .collect();
        Registry {
            detectors,
            matchers,
        }
    }

    pub fn detectors(&self) -> &[Box<dyn Detector>] {
        &self.detectors
    }

    /// Whether detector `i`'s own globs match `path`.
    pub fn matches(&self, i: usize, path: &str) -> bool {
        self.matchers[i].is_match(path)
    }
}

/// [`all_detectors`] with compiled globs, built on first use.
pub fn default_registry() -> &'static Registry {
    static R: OnceLock<Registry> = OnceLock::new();
    R.get_or_init(|| Registry::new(all_detectors()))
}

/// Whether `path` matches one of the detector's globs (see [`PathMatcher`]). Uses the
/// [`default_registry`]'s compiled matcher when `detector` is a registry detector (same id and the
/// same glob list), otherwise compiles the globs for this call.
pub fn matches_path(detector: &dyn Detector, path: &str) -> bool {
    let reg = default_registry();
    let globs = detector.globs();
    let cached = reg.detectors.iter().position(|d| {
        d.id() == detector.id() && std::ptr::eq(d.globs() as *const [&str], globs as *const [&str])
    });
    match cached {
        Some(i) => reg.matches(i, path),
        None => PathMatcher::new(globs).is_match(path),
    }
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::collections::HashMap;

    use super::*;

    #[allow(dead_code)]
    pub struct Files(pub HashMap<String, String>);

    impl DetectContext for Files {
        fn read_file(&self, p: &str) -> Option<String> {
            self.0.get(p).cloned()
        }
    }

    #[allow(dead_code)]
    pub fn files(pairs: &[(&str, &str)]) -> Files {
        Files(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
    }

    /// All matching detectors over one file; panics on a detector error.
    pub fn run_with(path: &str, text: &str, ctx: &dyn DetectContext) -> Vec<Finding> {
        try_run_with(path, text, ctx).expect("detector error")
    }

    pub fn try_run_with(
        path: &str,
        text: &str,
        ctx: &dyn DetectContext,
    ) -> Result<Vec<Finding>, DetectError> {
        let file = SourceFile {
            path: path.into(),
            text: text.into(),
        };
        let mut out = Vec::new();
        for d in all_detectors() {
            if matches_path(d.as_ref(), path) {
                out.extend(d.detect(&file, ctx)?);
            }
        }
        Ok(out)
    }

    pub fn run(path: &str, text: &str) -> Vec<Finding> {
        run_with(path, text, &NoContext)
    }

    #[allow(dead_code)]
    pub fn try_run(path: &str, text: &str) -> Result<Vec<Finding>, DetectError> {
        try_run_with(path, text, &NoContext)
    }

    pub fn start(f: &Finding) -> (u32, u32) {
        (f.range.start.line, f.range.start.character)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn examples_match_their_own_globs_and_ids_are_unique() {
        let all = all_detectors();
        let mut seen = std::collections::HashSet::new();
        for d in &all {
            assert!(seen.insert(d.id().to_string()), "duplicate id {}", d.id());
            assert!(!d.examples().is_empty(), "{} has no examples", d.id());
            for e in d.examples() {
                assert!(matches_path(d.as_ref(), e), "{} example {e}", d.id());
            }
        }
    }

    /// TS `allDetectors` order by detector id (the complete list).
    const TS_ORDER: &[&str] = &[
        "nvmrc",
        "python-version",
        "ruby-version",
        "java-version",
        "tool-versions",
        "mise",
        "sdkmanrc",
        "rust-toolchain",
        "global-json",
        "go-mod",
        "dockerfile",
        "compose",
        "yaml-images",
        "devcontainer",
        "gitlab-ci",
        "github-actions",
        "package-json",
        "pyproject",
        "gemfile",
        "composer-json",
        "dotnet-project",
        "maven",
        "gradle",
        "package-lock",
        "yarn-lock",
        "pnpm-lock",
        "uv-lock",
        "poetry-lock",
        "pipfile-lock",
        "requirements",
        "gemfile-lock",
        "composer-lock",
        "nuget-lock",
        "terraform",
        "serverless",
        "sam",
    ];

    #[test]
    fn registry_order_matches_ts() {
        let all = all_detectors();
        let ids: Vec<&str> = all.iter().map(|d| d.id()).collect();
        assert_eq!(ids, TS_ORDER);
    }
}
