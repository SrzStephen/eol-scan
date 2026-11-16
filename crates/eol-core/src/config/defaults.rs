//! The built-in configuration: tiers, cache TTL, API base URL and default excludes.

use serde::Serialize;

use crate::types::{Severity, TierConfig, TierSetting, YellowSetting};

pub const SCHEMA_URL: &str = "https://unpkg.com/eol-scan/schema/eolrc.schema.json";

pub const DEFAULT_EXCLUDES: [&str; 5] = [
    "**/node_modules/**",
    "**/.git/**",
    "**/vendor/**",
    "**/.venv/**",
    "**/dist/**",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unrecognised {
    Off,
    Hint,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct IgnoreRule {
    pub product: Option<String>,
    pub cycle: Option<String>,
    pub file: Option<String>,
    pub until: Option<String>,
    pub reason: Option<String>,
    pub index: usize,
    /// 0-based line of the `[[ignore]]` header (0 when it cannot be located).
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Config {
    pub cache_ttl_hours: f64,
    pub unrecognised: Unrecognised,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub api_base_url: String,
    pub tiers: TierConfig,
    pub ignore: Vec<IgnoreRule>,
}

pub fn default_config() -> Config {
    Config {
        cache_ttl_hours: 48.0,
        unrecognised: Unrecognised::Off,
        include: vec![],
        exclude: vec![],
        api_base_url: "https://endoflife.date/api/v1".into(),
        tiers: TierConfig {
            red: TierSetting {
                enabled: true,
                severity: Severity::Error,
            },
            yellow: YellowSetting {
                enabled: true,
                severity: Severity::Warning,
                days: 30,
            },
            orange: TierSetting {
                enabled: true,
                severity: Severity::Information,
            },
        },
        ignore: vec![],
    }
}
