//! The detector interface: input files, findings and errors.

use std::rc::Rc;

use serde::{Deserialize, Serialize};

use crate::types::{Ecosystem, Range, Source};

/// A file handed to a detector. `text` is shared with the engine's file cache, so passing a large
/// lockfile around never copies it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    pub path: String,
    pub text: Rc<str>,
}

/// Read access to other files of the scanned tree (workspace-relative path).
pub trait DetectContext {
    fn read_file(&self, rel_path: &str) -> Option<Rc<str>>;
}

/// A [`DetectContext`] that has no other files.
pub struct NoContext;

impl DetectContext for NoContext {
    fn read_file(&self, _rel_path: &str) -> Option<Rc<str>> {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Anchor {
    pub file: String,
    pub range: Range,
}

/// A version reference found in a file (TS `Finding`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub detector: String,
    pub ecosystem: Ecosystem,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub raw_version: String,
    pub source: Source,
    pub file: String,
    pub range: Range,
    pub context: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<Anchor>,
    /// Drop silently when the product is not tracked (library dependencies). TS `optional?: true`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
}

impl Finding {
    /// A finding with no `product`, `version`, `anchor` and `optional = false`.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        detector: &str,
        ecosystem: Ecosystem,
        name: impl Into<String>,
        raw_version: impl Into<String>,
        source: Source,
        file: &str,
        range: Range,
        context: impl Into<String>,
    ) -> Finding {
        Finding {
            detector: detector.to_string(),
            ecosystem,
            name: name.into(),
            product: None,
            version: None,
            raw_version: raw_version.into(),
            source,
            file: file.to_string(),
            range,
            context: context.into(),
            anchor: None,
            optional: false,
        }
    }
}

/// A file a detector could not process (TS: the detector throws and the engine records a
/// `ScanError { file, message }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectError {
    pub message: String,
}

impl std::fmt::Display for DetectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DetectError {}

impl From<crate::yaml::YamlError> for DetectError {
    fn from(e: crate::yaml::YamlError) -> Self {
        DetectError {
            message: e.to_string(),
        }
    }
}

pub type DetectResult = Result<Vec<Finding>, DetectError>;

/// `globs` are `globset` patterns (compile with `literal_separator(true)`; see
/// [`super::matches_path`]). Where the TS glob used the picomatch extglob `y?(a)ml`, the Rust
/// list has one pattern per spelling.
///
/// `Send + Sync` so a compiled registry can be shared ([`super::default_registry`]).
pub trait Detector: Send + Sync {
    fn id(&self) -> &str;
    fn globs(&self) -> &[&str];
    /// Example paths that must match `globs` (TS `examples`).
    fn examples(&self) -> &[&str];
    /// Never panics. `Err` corresponds to a TS detector throwing (the engine reports a ScanError).
    fn detect(&self, file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult;
}
