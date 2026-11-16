//! Detectors: find version references in source files. Ports of `packages/core/src/detectors/*`.
//!
//! Registry order is part of the contract (it must equal TS `allDetectors`): see [`all_detectors`].

use std::sync::OnceLock;

use crate::glob::PathMatcher;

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

    /// The detectors whose globs match `path`, in registry order.
    pub fn matching<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a dyn Detector> + 'a {
        self.detectors
            .iter()
            .zip(&self.matchers)
            .filter(move |(_, m)| m.is_match(path))
            .map(|(d, _)| d.as_ref())
    }
}

/// [`all_detectors`] with compiled globs, built on first use.
pub fn default_registry() -> &'static Registry {
    static R: OnceLock<Registry> = OnceLock::new();
    R.get_or_init(|| Registry::new(all_detectors()))
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::collections::HashMap;

    use super::*;

    #[allow(dead_code)]
    pub struct Files(pub HashMap<String, String>);

    impl DetectContext for Files {
        fn read_file(&self, p: &str) -> Option<std::rc::Rc<str>> {
            self.0.get(p).map(|t| t.as_str().into())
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
        for d in default_registry().matching(path) {
            out.extend(d.detect(&file, ctx)?);
        }
        Ok(out)
    }

    /// Whether the registry detector `id` matches `path`.
    pub fn matches(id: &str, path: &str) -> bool {
        default_registry().matching(path).any(|d| d.id() == id)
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
        let reg = default_registry();
        let mut seen = std::collections::HashSet::new();
        for (i, d) in reg.detectors().iter().enumerate() {
            assert!(seen.insert(d.id().to_string()), "duplicate id {}", d.id());
            assert!(!d.examples().is_empty(), "{} has no examples", d.id());
            for e in d.examples() {
                assert!(reg.matches(i, e), "{} example {e}", d.id());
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
