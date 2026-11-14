//! Port of `util/json-deps.ts`: string-valued members of top-level JSON sections, with offsets.

use super::line_index::LineIndex;
use crate::detectors::jsonc::{parse_json, Kind, Node};
use crate::detectors::types::{DetectError, Finding};
use crate::ranges::{lower_bound, RangeFlavor};
use crate::types::{Ecosystem, Source};

/// A string member of a section. `start..end` is the source span of the string contents (byte
/// offsets, quotes excluded); `raw` is the decoded value.
#[derive(Debug, Clone)]
pub struct Entry {
    pub section: String,
    pub name: String,
    pub raw: String,
    pub start: usize,
    pub end: usize,
}

/// Parses with `jsonc-parser` defaults; the error text is TS's `Invalid JSON: <code>`.
pub fn parse_checked(text: &str) -> Result<Node, DetectError> {
    parse_json(text).map_err(|e| DetectError {
        message: format!("Invalid JSON: {}", e.code),
    })
}

/// Entries of the sections `sections` (in that order) of an already parsed root.
pub fn entries_of(root: &Node, sections: &[&str]) -> Vec<Entry> {
    let Kind::Object(props) = &root.kind else {
        return vec![];
    };
    let mut out = Vec::new();
    for section in sections {
        // TS: `children.find(p => key === section)`, then it must be an object.
        let Some((_, sec)) = props.iter().find(|(k, _)| k == section) else {
            continue;
        };
        let Kind::Object(members) = &sec.kind else {
            continue;
        };
        for (name, v) in members {
            let Kind::Str(raw) = &v.kind else { continue };
            out.push(Entry {
                section: section.to_string(),
                name: name.clone(),
                raw: raw.clone(),
                start: v.start + 1,
                end: v.end - 1,
            });
        }
    }
    out
}

/// String-valued members of the top-level object sections `sections`.
pub fn json_entries(text: &str, sections: &[&str]) -> Result<Vec<Entry>, DetectError> {
    Ok(entries_of(&parse_checked(text)?, sections))
}

pub struct EntryKind<'a> {
    pub ecosystem: Ecosystem,
    pub product: Option<&'a str>,
    pub name: Option<&'a str>,
}

pub fn range_finding(
    detector: &str,
    path: &str,
    ix: &LineIndex,
    e: &Entry,
    flavor: RangeFlavor,
    kind: EntryKind,
    base: &str,
) -> Finding {
    let mut f = Finding::new(
        detector,
        kind.ecosystem,
        kind.name.unwrap_or(&e.name),
        e.raw.clone(),
        Source::Range,
        path,
        ix.range(e.start, e.end),
        format!("{base} {}.{} {}", e.section, e.name, e.raw),
    );
    match kind.product {
        Some(p) => f.product = Some(p.to_string()),
        None => f.optional = true,
    }
    f.version = lower_bound(&e.raw, flavor);
    f
}
