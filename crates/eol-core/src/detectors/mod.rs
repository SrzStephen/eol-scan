//! Detectors: find version references in source files. Ports of `packages/core/src/detectors/*`.
//!
//! Registry order is part of the contract (it must equal TS `allDetectors`): see [`all_detectors`].

use globset::GlobBuilder;

pub mod devcontainer;
pub mod dockerfile;
pub mod github_actions;
pub mod gitlab_ci;
pub mod image_ref;
pub mod js_lockfiles;
mod jsonc;
pub mod node_manifest;
pub mod nuget_lockfile;
pub mod php_lockfile;
pub mod php_manifest;
pub mod products;
pub mod python_lockfiles;
pub mod python_manifest;
pub mod ruby_lockfile;
pub mod ruby_manifest;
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
/// serverlessSam. Tasks 8 and 9 append their groups below, in exactly that order, at the marker.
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
    all.extend(js_lockfiles::detectors());
    all.extend(python_lockfiles::detectors());
    all.extend(ruby_lockfile::detectors());
    all.extend(php_lockfile::detectors());
    all.extend(nuget_lockfile::detectors());
    // --- Task 9 slots in here, in TS order: dotnet_project, maven, gradle. The lockfile
    // detectors below follow them; terraform and serverless_sam come last. Each module exposes
    // `pub fn detectors() -> Vec<Box<dyn Detector>>`; add its product ids to `products.rs`.
    all
}

/// Whether `path` matches one of the detector's globs (picomatch `{ dot: true }` semantics:
/// `*` does not cross `/`, dotfiles match).
pub fn matches_path(detector: &dyn Detector, path: &str) -> bool {
    detector.globs().iter().any(|g| {
        GlobBuilder::new(g)
            .literal_separator(true)
            .build()
            .is_ok_and(|g| g.compile_matcher().is_match(path))
    })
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

    /// Ids of detectors not ported yet. Task 9 ports them and empties this list, after which the
    /// registry must equal `TS_ORDER` exactly.
    const NOT_PORTED_YET: &[&str] = &[
        "dotnet-project",
        "maven",
        "gradle",
        "terraform",
        "serverless",
        "sam",
    ];

    #[test]
    fn registry_order_matches_ts() {
        let all = all_detectors();
        let ids: Vec<&str> = all.iter().map(|d| d.id()).collect();
        let want: Vec<&str> = TS_ORDER
            .iter()
            .copied()
            .filter(|id| !NOT_PORTED_YET.contains(id))
            .collect();
        assert_eq!(ids, want);
    }
}
