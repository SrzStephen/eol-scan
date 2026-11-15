//! Port of `packages/cli/test/sarif.test.ts`.

mod common;

use common::*;
use eol_cli::format::{format_sarif, SarifOptions, Severities, DEFAULT_SEVERITIES};
use eol_core::types::Severity;
use serde_json::{json, Value};

fn sarif(sev: Severities) -> Value {
    serde_json::to_value(format_sarif(
        &sample_result(),
        &SarifOptions {
            tool_version: "0.1.0",
            severities: sev,
        },
    ))
    .unwrap()
}

fn rule_levels(s: &Value) -> Vec<(String, String)> {
    s["runs"][0]["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["ruleId"].as_str().unwrap().into(),
                r["level"].as_str().unwrap().into(),
            )
        })
        .collect()
}

#[test]
fn is_sarif_2_1_0() {
    let s = sarif(DEFAULT_SEVERITIES);
    assert_eq!(s["version"], "2.1.0");
    assert_eq!(
        s["$schema"],
        "https://json.schemastore.org/sarif-2.1.0.json"
    );
    assert_eq!(s["runs"][0]["tool"]["driver"]["version"], "0.1.0");
}

#[test]
fn declares_three_rules() {
    let s = sarif(DEFAULT_SEVERITIES);
    let ids: Vec<&str> = s["runs"][0]["tool"]["driver"]["rules"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["EOL001", "EOL002", "EOL003"]);
}

#[test]
fn maps_severity_to_level() {
    let want: Vec<(String, String)> = [
        ("EOL001", "error"),
        ("EOL003", "warning"),
        ("EOL002", "note"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    assert_eq!(rule_levels(&sarif(DEFAULT_SEVERITIES)), want);
}

#[test]
fn honours_configured_severities() {
    let s = sarif(Severities {
        red: Severity::Warning,
        yellow: Severity::Hint,
        orange: Severity::Error,
    });
    let want: Vec<(String, String)> = [
        ("EOL001", "warning"),
        ("EOL003", "note"),
        ("EOL002", "error"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    assert_eq!(rule_levels(&s), want);
}

#[test]
fn one_based_regions_on_the_anchor() {
    let s = sarif(DEFAULT_SEVERITIES);
    assert_eq!(
        s["runs"][0]["results"][0]["locations"][0]["physicalLocation"],
        json!({ "artifactLocation": { "uri": ".nvmrc" }, "region": { "startLine": 1, "startColumn": 1, "endLine": 1, "endColumn": 3 } })
    );
}

#[test]
fn carries_the_item_message() {
    let s = sarif(DEFAULT_SEVERITIES);
    assert_eq!(
        s["runs"][0]["results"][0]["message"]["text"],
        "nodejs 16 reached end of life on 2023-09-11 (.nvmrc)."
    );
}

#[test]
fn excludes_ignored_and_unknown_items() {
    let s = sarif(DEFAULT_SEVERITIES);
    let uris: Vec<&str> = s["runs"][0]["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            r["locations"][0]["physicalLocation"]["artifactLocation"]["uri"]
                .as_str()
                .unwrap()
        })
        .collect();
    assert!(!uris.contains(&"legacy/.nvmrc"));
    assert!(!uris.contains(&"tools.txt"));
    assert_eq!(uris.len(), 3);
}

#[test]
fn format_sarif_writes_sarif_to_stdout() {
    let r = cli(&["--format", "sarif", "--today", "2026-10-19", &repo("basic")]);
    let j: Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(j["version"], "2.1.0");
}
