//! Port of `packages/cli/src/format/sarif.ts`. Structs (not `json!`) keep the TS key order.

use eol_core::engine::ScanResult;
use eol_core::types::{Severity, Tier};
use serde::Serialize;

/// Severity per SARIF-reported tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Severities {
    pub red: Severity,
    pub yellow: Severity,
    pub orange: Severity,
}

/// `DEFAULT_SEVERITIES`.
pub const DEFAULT_SEVERITIES: Severities = Severities {
    red: Severity::Error,
    yellow: Severity::Warning,
    orange: Severity::Information,
};

pub struct SarifOptions<'a> {
    pub tool_version: &'a str,
    pub severities: Severities,
}

struct Rule {
    id: &'static str,
    tier: Tier,
    name: &'static str,
    description: &'static str,
}

const RULES: [Rule; 3] = [
    Rule {
        id: "EOL001",
        tier: Tier::Red,
        name: "EndOfLife",
        description: "The version has reached end of life.",
    },
    Rule {
        id: "EOL002",
        tier: Tier::Orange,
        name: "ActiveSupportEnded",
        description: "Active support for the version has ended; only security fixes remain.",
    },
    Rule {
        id: "EOL003",
        tier: Tier::Yellow,
        name: "EndOfLifeSoon",
        description: "The version is approaching end of life.",
    },
];

fn level(s: Severity) -> &'static str {
    match s {
        Severity::Error => "error",
        Severity::Warning => "warning",
        Severity::Information | Severity::Hint => "note",
    }
}

impl Severities {
    fn of(&self, t: Tier) -> Severity {
        match t {
            Tier::Red => self.red,
            Tier::Yellow => self.yellow,
            _ => self.orange,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Sarif {
    #[serde(rename = "$schema")]
    pub schema: &'static str,
    pub version: &'static str,
    pub runs: Vec<Run>,
}

#[derive(Debug, Serialize)]
pub struct Run {
    pub tool: Tool,
    pub results: Vec<SarifResult>,
}

#[derive(Debug, Serialize)]
pub struct Tool {
    pub driver: Driver,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Driver {
    pub name: &'static str,
    pub version: String,
    pub information_uri: &'static str,
    pub rules: Vec<SarifRule>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SarifRule {
    pub id: &'static str,
    pub name: &'static str,
    pub short_description: Text,
    pub default_configuration: Level,
}

#[derive(Debug, Serialize)]
pub struct Text {
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct Level {
    pub level: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SarifResult {
    pub rule_id: &'static str,
    pub level: &'static str,
    pub message: Text,
    pub locations: Vec<Location>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub physical_location: PhysicalLocation,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalLocation {
    pub artifact_location: ArtifactLocation,
    pub region: Region,
}

#[derive(Debug, Serialize)]
pub struct ArtifactLocation {
    pub uri: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Region {
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

pub fn format_sarif(result: &ScanResult, opts: &SarifOptions) -> Sarif {
    let mut results: Vec<SarifResult> = RULES
        .iter()
        .flat_map(|rule| {
            result
                .items
                .iter()
                .filter(move |i| i.tier() == rule.tier && i.ignored_by.is_none())
                .map(move |i| SarifResult {
                    rule_id: rule.id,
                    level: level(opts.severities.of(rule.tier)),
                    message: Text {
                        text: i.message.clone(),
                    },
                    locations: vec![Location {
                        physical_location: PhysicalLocation {
                            artifact_location: ArtifactLocation {
                                uri: i.anchor_file.clone(),
                            },
                            region: Region {
                                start_line: i.anchor_range.start.line + 1,
                                start_column: i.anchor_range.start.character + 1,
                                end_line: i.anchor_range.end.line + 1,
                                end_column: i.anchor_range.end.character + 1,
                            },
                        },
                    }],
                })
        })
        .collect();
    // Results are ordered red, yellow, orange (urgency order); the sort is stable.
    let order = ["EOL001", "EOL003", "EOL002"];
    results.sort_by_key(|r| order.iter().position(|o| *o == r.rule_id));
    Sarif {
        schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: vec![Run {
            tool: Tool {
                driver: Driver {
                    name: "eol-scan",
                    version: opts.tool_version.to_string(),
                    information_uri: "https://endoflife.date",
                    rules: RULES
                        .iter()
                        .map(|r| SarifRule {
                            id: r.id,
                            name: r.name,
                            short_description: Text {
                                text: r.description.to_string(),
                            },
                            default_configuration: Level {
                                level: level(opts.severities.of(r.tier)),
                            },
                        })
                        .collect(),
                },
            },
            results,
        }],
    }
}
