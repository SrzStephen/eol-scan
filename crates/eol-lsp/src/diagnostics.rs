//! Inventory items and config problems as LSP diagnostics, per file URI.

use eol_core::config::{ConfigError, ConfigWarning, Unrecognised};
use eol_core::engine::InventoryItem;
use eol_core::types::{Position, Range, Severity, Tier};

use crate::protocol::{severity, CodeDescription, Diagnostic, DiagnosticData};
use crate::uri::encode_uri_component;

pub const DIAGNOSTIC_SOURCE: &str = "eol-scan";

/// Diagnostics keyed by document URI, in first-insertion order (a JS `Map`).
pub type UriMap = Vec<(String, Vec<Diagnostic>)>;

/// Insert or replace the entry for `uri` (JS `Map.set`).
pub(crate) fn map_set(map: &mut UriMap, uri: String, d: Vec<Diagnostic>) {
    match map.iter_mut().find(|(u, _)| *u == uri) {
        Some(e) => e.1 = d,
        None => map.push((uri, d)),
    }
}

/// The severity for each reportable tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Severities {
    pub red: Severity,
    pub yellow: Severity,
    pub orange: Severity,
}

pub(crate) fn lsp_severity(s: Severity) -> u8 {
    match s {
        Severity::Error => severity::ERROR,
        Severity::Warning => severity::WARNING,
        Severity::Information => severity::INFORMATION,
        Severity::Hint => severity::HINT,
    }
}

/// `${folderUri without trailing /}/${each segment encodeURIComponent'd}`.
pub fn file_uri(folder_uri: &str, rel_path: &str) -> String {
    let base = folder_uri.trim_end_matches('/');
    let rel: Vec<String> = rel_path.split('/').map(encode_uri_component).collect();
    format!("{base}/{}", rel.join("/"))
}

pub fn to_diagnostics(
    items: &[InventoryItem],
    folder_uri: &str,
    severities: &Severities,
    unrecognised: Unrecognised,
) -> UriMap {
    let mut out: UriMap = Vec::new();
    for item in items {
        if item.ignored_by.is_some() {
            continue;
        }
        let (sev, code) = match item.tier() {
            Tier::Red => (lsp_severity(severities.red), "EOL001"),
            Tier::Orange => (lsp_severity(severities.orange), "EOL002"),
            Tier::Yellow => (lsp_severity(severities.yellow), "EOL003"),
            Tier::Unknown if unrecognised == Unrecognised::Hint => (severity::HINT, "EOL000"),
            _ => continue,
        };
        let diagnostic = Diagnostic {
            range: item.anchor_range,
            severity: sev,
            code: Some(code.into()),
            code_description: item.link.clone().map(|href| CodeDescription { href }),
            source: DIAGNOSTIC_SOURCE.into(),
            message: item.message.clone(),
            data: Some(DiagnosticData {
                item_id: item.id.clone(),
                folder_uri: folder_uri.into(),
                tier: item.tier(),
                file: item.file.clone(),
                product: item.product.clone(),
                cycle: item.cycle().map(String::from),
                link: item.link.clone(),
            }),
        };
        let uri = file_uri(folder_uri, &item.anchor_file);
        match out.iter_mut().find(|(u, _)| *u == uri) {
            Some((_, list)) => list.push(diagnostic),
            None => out.push((uri, vec![diagnostic])),
        }
    }
    out
}

/// LSP uinteger is capped at 2^31-1; larger values can make strict clients reject the message.
pub const LINE_END: u32 = 2_147_483_647;

fn line_range(line: u32) -> Range {
    Range {
        start: Position { line, character: 0 },
        end: Position {
            line,
            character: LINE_END,
        },
    }
}

pub fn config_diagnostics(
    err: Option<&ConfigError>,
    warnings: &[ConfigWarning],
) -> Vec<Diagnostic> {
    let mut out = Vec::new();
    if let Some(err) = err {
        let line = err.line.unwrap_or(0);
        let range = match err.column {
            Some(character) => Range {
                start: Position { line, character },
                end: Position {
                    line,
                    character: LINE_END,
                },
            },
            None => line_range(line),
        };
        out.push(Diagnostic {
            range,
            severity: severity::ERROR,
            code: None,
            code_description: None,
            source: DIAGNOSTIC_SOURCE.into(),
            message: err.message.clone(),
            data: None,
        });
    }
    for w in warnings {
        out.push(Diagnostic {
            range: line_range(w.line),
            severity: severity::INFORMATION,
            code: None,
            code_description: None,
            source: DIAGNOSTIC_SOURCE.into(),
            message: w.message.clone(),
            data: None,
        });
    }
    out
}
