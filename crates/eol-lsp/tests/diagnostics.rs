//! Port of `packages/cli/test/lsp/diagnostics.test.ts`.

mod common;

use common::sample_result;
use eol_core::config::{ConfigError, ConfigWarning, Unrecognised};
use eol_core::engine::InventoryItem;
use eol_core::types::Severity;
use eol_lsp::diagnostics::{config_diagnostics, to_diagnostics, Severities};
use serde_json::{json, Value};

const DEFAULT: Severities = Severities {
    red: Severity::Error,
    yellow: Severity::Warning,
    orange: Severity::Information,
};
const LINK: &str = "https://endoflife.date/nodejs";

/// sampleResult order: red .nvmrc, orange .python-version, yellow docker-compose.yml, ignored legacy/.nvmrc, unknown tools.txt
fn items() -> (InventoryItem, Vec<InventoryItem>) {
    let s = sample_result().items;
    let mut red = s[0].clone();
    red.link = Some(LINK.into());
    let all = vec![
        s[0].clone(),
        s[2].clone(),
        s[1].clone(),
        s[3].clone(),
        s[4].clone(),
    ];
    (red, all)
}

fn get(map: &[(String, Vec<eol_lsp::protocol::Diagnostic>)], uri: &str) -> Option<Vec<Value>> {
    map.iter()
        .find(|(u, _)| u == uri)
        .map(|(_, d)| d.iter().map(|x| serde_json::to_value(x).unwrap()).collect())
}

#[test]
fn maps_tiers_to_severity_code_href_data() {
    let (red, all) = items();
    let list = vec![
        red.clone(),
        all[1].clone(),
        all[2].clone(),
        all[3].clone(),
        all[4].clone(),
    ];
    let map = to_diagnostics(&list, "file:///r", &DEFAULT, Unrecognised::Off);
    let d = get(&map, "file:///r/.nvmrc").unwrap();
    assert_eq!(
        d[0],
        json!({
            "range": serde_json::to_value(red.anchor_range).unwrap(), "severity": 1, "code": "EOL001",
            "codeDescription": { "href": LINK }, "source": "eol-scan", "message": red.message,
            "data": { "itemId": red.id, "folderUri": "file:///r", "product": "nodejs", "cycle": "16", "tier": "red", "link": LINK, "file": ".nvmrc" },
        })
    );
    let y = &get(&map, "file:///r/docker-compose.yml").unwrap()[0];
    assert_eq!(
        (y["severity"].clone(), y["code"].clone()),
        (json!(2), json!("EOL003"))
    );
    let o = &get(&map, "file:///r/.python-version").unwrap()[0];
    assert_eq!(
        (o["severity"].clone(), o["code"].clone()),
        (json!(3), json!("EOL002"))
    );
    assert!(get(&map, "file:///r/legacy/.nvmrc").is_none());
    assert!(get(&map, "file:///r/tools.txt").is_none());
    // No link: no codeDescription and no data.link.
    let y = &get(&map, "file:///r/docker-compose.yml").unwrap()[0];
    assert!(y.get("codeDescription").is_none());
    assert!(y["data"].get("link").is_none());
}

#[test]
fn unknown_items_become_hint_eol000_when_unrecognised_is_hint() {
    let (_, all) = items();
    let map = to_diagnostics(&all, "file:///r", &DEFAULT, Unrecognised::Hint);
    let d = get(&map, "file:///r/tools.txt").unwrap();
    assert_eq!(d.len(), 1);
    assert_eq!(d[0]["severity"], 4);
    assert_eq!(d[0]["code"], "EOL000");
    assert_eq!(d[0]["message"], all[4].message.as_str());
    assert_eq!(d[0]["source"], "eol-scan");
    assert_eq!(d[0]["data"]["tier"], "unknown");
    assert_eq!(d[0]["data"]["file"], "tools.txt");
    assert!(d[0]["data"].get("product").is_none());
}

#[test]
fn severity_overrides_apply() {
    let (_, all) = items();
    let sev = Severities {
        red: Severity::Hint,
        yellow: Severity::Error,
        orange: Severity::Warning,
    };
    let map = to_diagnostics(&all, "file:///r", &sev, Unrecognised::Off);
    assert_eq!(get(&map, "file:///r/.nvmrc").unwrap()[0]["severity"], 4);
    assert_eq!(
        get(&map, "file:///r/docker-compose.yml").unwrap()[0]["severity"],
        1
    );
    assert_eq!(
        get(&map, "file:///r/.python-version").unwrap()[0]["severity"],
        2
    );
    // codes follow the tier, not the severity
    assert_eq!(get(&map, "file:///r/.nvmrc").unwrap()[0]["code"], "EOL001");
}

#[test]
fn places_a_finding_on_its_anchor_file_and_percent_encodes_path_segments() {
    let (_, all) = items();
    let mut item = all[0].clone();
    item.file = "package-lock.json".into();
    item.anchor_file = "my app/package.json".into();
    let map = to_diagnostics(&[item], "file:///r/", &DEFAULT, Unrecognised::Off);
    let keys: Vec<&str> = map.iter().map(|(u, _)| u.as_str()).collect();
    assert_eq!(keys, ["file:///r/my%20app/package.json"]);
    assert_eq!(
        get(&map, "file:///r/my%20app/package.json").unwrap()[0]["data"]["file"],
        "package-lock.json"
    );
}

#[test]
fn file_uri_uses_encode_uri_component_per_segment() {
    assert_eq!(
        eol_lsp::diagnostics::file_uri("file:///r//", "a b/ü😀/x@y+z#.txt"),
        "file:///r/a%20b/%C3%BC%F0%9F%98%80/x%40y%2Bz%23.txt"
    );
    assert_eq!(
        eol_lsp::diagnostics::file_uri("file:///r", "a-_.!~*'()"),
        "file:///r/a-_.!~*'()"
    );
}

#[test]
fn diagnostics_group_by_uri_in_first_seen_order() {
    let (_, all) = items();
    let mut second = all[0].clone();
    second.id = "other".into();
    let map = to_diagnostics(
        &[all[0].clone(), all[1].clone(), second],
        "file:///r",
        &DEFAULT,
        Unrecognised::Off,
    );
    let keys: Vec<&str> = map.iter().map(|(u, _)| u.as_str()).collect();
    assert_eq!(keys, ["file:///r/.nvmrc", "file:///r/docker-compose.yml"]);
    assert_eq!(map[0].1.len(), 2);
}

fn cerr(message: &str, line: Option<u32>, column: Option<u32>) -> ConfigError {
    ConfigError {
        message: message.into(),
        line,
        column,
    }
}

#[test]
fn config_warnings_and_errors_become_diagnostics_on_eolrc_lines() {
    let err = cerr("cache_ttl_hours: must be integer", Some(3), Some(4));
    let d = config_diagnostics(
        Some(&err),
        &[ConfigWarning {
            line: 7,
            message: "Ignore entry has no `until` or `reason`.".into(),
        }],
    );
    let d: Vec<Value> = d.iter().map(|x| serde_json::to_value(x).unwrap()).collect();
    assert_eq!(d.len(), 2);
    assert_eq!(
        d[0],
        json!({ "range": { "start": { "line": 3, "character": 4 }, "end": { "line": 3, "character": 2147483647 } },
                "severity": 1, "source": "eol-scan", "message": "cache_ttl_hours: must be integer" })
    );
    assert_eq!(d[1]["severity"], 3);
    assert_eq!(d[1]["source"], "eol-scan");
    assert_eq!(d[1]["range"]["start"], json!({ "line": 7, "character": 0 }));
}

#[test]
fn puts_an_error_without_a_line_on_line_0_and_returns_nothing_when_clean() {
    let d = config_diagnostics(Some(&cerr("bad", None, None)), &[]);
    assert_eq!(d[0].range.start.line, 0);
    assert_eq!(d[0].range.start.character, 0);
    assert!(config_diagnostics(None, &[]).is_empty());
}

#[test]
fn end_of_line_characters_are_valid_lsp_uintegers() {
    let d = config_diagnostics(
        Some(&cerr("bad", Some(1), Some(2))),
        &[ConfigWarning {
            line: 4,
            message: "w".into(),
        }],
    );
    for x in &d {
        assert!(x.range.end.character <= 2147483647);
    }
    let line_only = config_diagnostics(Some(&cerr("bad", Some(1), None)), &[]);
    assert!(line_only[0].range.end.character <= 2147483647);
    assert_eq!(line_only[0].range.start.character, 0);
}
