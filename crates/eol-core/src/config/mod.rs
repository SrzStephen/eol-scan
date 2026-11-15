//! Port of `config/load.ts` (the pure parts: parse + validate + merge over defaults).
//! File discovery and reading belong to the host.

pub mod append;
pub mod defaults;
pub mod ignore;
mod schema;

pub use defaults::*;

use toml::value::Datetime;
use toml::{Table, Value};

use crate::dates::format_iso;
use crate::position::utf16_col;
use crate::types::{Severity, TierConfig};

/// The embedded config schema (copy of `schema/eolrc.schema.json`).
pub const SCHEMA_JSON: &str = include_str!("../../data/eolrc.schema.json");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    pub message: String,
    /// 0-based; only for TOML syntax errors (schema errors carry no position, as in TS).
    pub line: Option<u32>,
    pub column: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigWarning {
    pub message: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LoadedConfig {
    pub config: Config,
    pub warnings: Vec<ConfigWarning>,
}

/// Mirrors `isoDates`: dates become `YYYY-MM-DD` strings (local calendar date, offset ignored, as smol-toml).
fn datetime_to_string(dt: &Datetime) -> String {
    let Some(d) = dt.date else {
        // Local time: TS slices the ISO string to 10 chars; any non-date string behaves the same.
        return dt
            .time
            .map(|t| format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second.unwrap_or(0)))
            .unwrap_or_default();
    };
    format_iso(i32::from(d.year), u32::from(d.month), u32::from(d.day))
}

fn isoify(v: Value) -> Value {
    match v {
        Value::Datetime(dt) => Value::String(datetime_to_string(&dt)),
        Value::Array(a) => Value::Array(a.into_iter().map(isoify).collect()),
        Value::Table(t) => Value::Table(t.into_iter().map(|(k, v)| (k, isoify(v))).collect()),
        v => v,
    }
}

fn ignore_lines(text: &str) -> Vec<u32> {
    text.split('\n')
        .enumerate()
        .filter(|(_, l)| l.trim_start().starts_with("[[ignore]]"))
        .map(|(i, _)| i as u32)
        .collect()
}

fn syntax_error(text: &str, e: &toml::de::Error) -> ConfigError {
    let (line, column) = error_position(text, e.span().map_or(0, |s| s.start));
    ConfigError {
        message: format!("Invalid TOML document: {}", e.message()),
        line: Some(line),
        column: Some(column),
    }
}

/// 0-based line and UTF-16 column of byte `offset`. An offset past the end or inside a
/// multi-byte character is moved down to the previous char boundary, so it can never panic.
fn error_position(text: &str, offset: usize) -> (u32, u32) {
    let mut offset = offset.min(text.len());
    while !text.is_char_boundary(offset) {
        offset -= 1;
    }
    let before = &text[..offset];
    let line = before.matches('\n').count();
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let line_text = text[line_start..].split('\n').next().unwrap_or("");
    (line as u32, utf16_col(line_text, offset - line_start))
}

fn str_of(t: &Table, k: &str) -> Option<String> {
    t.get(k).and_then(Value::as_str).map(str::to_owned)
}

fn severity(s: &str) -> Severity {
    match s {
        "error" => Severity::Error,
        "warning" => Severity::Warning,
        "information" => Severity::Information,
        _ => Severity::Hint,
    }
}

fn strings(t: &Table, k: &str) -> Option<Vec<String>> {
    t.get(k).and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}

fn merge_tiers(t: &Table, tiers: &mut TierConfig) {
    let Some(t) = t.get("tiers").and_then(Value::as_table) else {
        return;
    };
    fn apply(sub: Option<&Table>, enabled: &mut bool, sev: &mut Severity, days: Option<&mut u32>) {
        let Some(sub) = sub else { return };
        if let Some(b) = sub.get("enabled").and_then(Value::as_bool) {
            *enabled = b;
        }
        if let Some(s) = sub.get("severity").and_then(Value::as_str) {
            *sev = severity(s);
        }
        if let (Some(d), Some(slot)) = (sub.get("days"), days) {
            let n = match d {
                Value::Integer(i) => *i as f64,
                Value::Float(f) => *f,
                _ => return,
            };
            *slot = n as u32;
        }
    }
    let get = |k: &str| t.get(k).and_then(Value::as_table);
    apply(
        get("red"),
        &mut tiers.red.enabled,
        &mut tiers.red.severity,
        None,
    );
    apply(
        get("yellow"),
        &mut tiers.yellow.enabled,
        &mut tiers.yellow.severity,
        Some(&mut tiers.yellow.days),
    );
    apply(
        get("orange"),
        &mut tiers.orange.enabled,
        &mut tiers.orange.severity,
        None,
    );
}

/// Parse and validate `.eolrc.toml` text, returning the merged config plus warnings.
pub fn parse_config(text: &str) -> Result<LoadedConfig, Vec<ConfigError>> {
    let raw = text
        .parse::<Table>()
        .map_err(|e| vec![syntax_error(text, &e)])?;
    let data = isoify(Value::Table(raw));
    if let Err(e) = schema::validate(SCHEMA_JSON, &data) {
        let key = schema::render_path(&e.path);
        let key = if key.is_empty() { "(root)" } else { &key };
        return Err(vec![ConfigError {
            message: format!("{key}: {}", e.message),
            line: None,
            column: None,
        }]);
    }
    let t = data.as_table().expect("validated as object");
    let lines = ignore_lines(text);
    let mut warnings = Vec::new();
    let mut ignore = Vec::new();
    for (index, r) in t
        .get("ignore")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_table)
        .enumerate()
    {
        let line = lines.get(index).copied().unwrap_or(0);
        let rule = IgnoreRule {
            product: str_of(r, "product"),
            cycle: str_of(r, "cycle"),
            file: str_of(r, "file"),
            until: str_of(r, "until"),
            reason: str_of(r, "reason"),
            index,
            line,
        };
        // JS truthiness: an empty string counts as missing.
        if rule.until.as_deref().unwrap_or("").is_empty()
            || rule.reason.as_deref().unwrap_or("").is_empty()
        {
            warnings.push(ConfigWarning {
                line,
                message: "Ignore entry has no `until` or `reason`; add them so the suppression is reviewed.".into(),
            });
        }
        ignore.push(rule);
    }
    let mut config = default_config();
    if let Some(n) = t.get("cache_ttl_hours") {
        config.cache_ttl_hours = match n {
            Value::Integer(i) => *i as f64,
            Value::Float(f) => *f,
            _ => config.cache_ttl_hours,
        };
    }
    if let Some(u) = t.get("unrecognised").and_then(Value::as_str) {
        config.unrecognised = if u == "hint" {
            Unrecognised::Hint
        } else {
            Unrecognised::Off
        };
    }
    if let Some(v) = strings(t, "include") {
        config.include = v;
    }
    if let Some(v) = strings(t, "exclude") {
        config.exclude = v;
    }
    if let Some(u) = str_of(t, "api_base_url") {
        config.api_base_url = u;
    }
    merge_tiers(t, &mut config.tiers);
    config.ignore = ignore;
    Ok(LoadedConfig { config, warnings })
}

/// `parse_config` without the warnings.
pub fn load_config(text: &str) -> Result<Config, Vec<ConfigError>> {
    parse_config(text).map(|l| l.config)
}

#[cfg(test)]
mod tests {
    use super::error_position;

    #[test]
    fn error_offset_inside_a_multibyte_char_is_clamped_not_a_panic() {
        // `é` is bytes 2..4, `😀` bytes 4..8, `\n` byte 8.
        let text = "# é😀\nkey = ";
        for off in 0..=text.len() + 3 {
            let _ = error_position(text, off);
        }
        // Inside the emoji: clamped down to its start (UTF-16 column 3).
        assert_eq!(error_position(text, 5), (0, 3));
        assert_eq!(error_position(text, 7), (0, 3));
        assert_eq!(error_position(text, 13), (1, 4));
    }
}
