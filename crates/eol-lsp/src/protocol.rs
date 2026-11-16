//! The custom LSP surface the extension uses (`eol/inventory`, commands, diagnostic data), plus
//! the few standard LSP shapes the server reads and emits. JSON field names and optionality are
//! part of the contract with the extension.

use eol_core::engine::{InventoryItem, ScanError};
use eol_core::types::{Range, Severity, Tier};
use lsp_server::Message;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const INVENTORY_REQUEST: &str = "eol/inventory";
pub const INVENTORY_CHANGED: &str = "eol/inventoryChanged";

/// TS `SERVER_COMMANDS`.
pub mod commands {
    pub const REFRESH: &str = "eol.server.refresh";
    pub const RESCAN: &str = "eol.server.rescan";
    pub const ADD_IGNORE: &str = "eol.server.addIgnore";
    pub const OPEN_URL: &str = "eol.server.openUrl";
    /// `Object.values(SERVER_COMMANDS)`.
    pub const ALL: [&str; 4] = [REFRESH, RESCAN, ADD_IGNORE, OPEN_URL];
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInventory {
    pub uri: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub config_path: Option<String>,
    pub items: Vec<InventoryItem>,
    pub errors: Vec<ScanError>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogInfo {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fetched_at: Option<String>,
    pub stale: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub warning: Option<String>,
}

/// Result of `eol/inventory`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InventoryPayload {
    pub folders: Vec<FolderInventory>,
    pub catalog: CatalogInfo,
}

/// The parts of incoming LSP params the server reads. Unknown fields are ignored.
pub mod params {
    use serde::Deserialize;

    #[derive(Debug, Deserialize)]
    pub struct WorkspaceFolder {
        pub uri: String,
        #[serde(default)]
        pub name: String,
    }

    #[derive(Debug, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Initialize {
        pub root_uri: Option<String>,
        pub workspace_folders: Option<Vec<WorkspaceFolder>>,
    }

    #[derive(Debug, Deserialize)]
    pub struct FileEvent {
        pub uri: String,
    }

    #[derive(Debug, Default, Deserialize)]
    pub struct DidChangeWatchedFiles {
        #[serde(default)]
        pub changes: Vec<FileEvent>,
    }

    #[derive(Debug, Default, Deserialize)]
    pub struct WorkspaceFoldersChange {
        #[serde(default)]
        pub added: Vec<WorkspaceFolder>,
        #[serde(default)]
        pub removed: Vec<WorkspaceFolder>,
    }

    #[derive(Debug, Default, Deserialize)]
    pub struct DidChangeWorkspaceFolders {
        #[serde(default)]
        pub event: WorkspaceFoldersChange,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ExecuteCommand {
        pub command: String,
        #[serde(default)]
        pub arguments: Vec<serde_json::Value>,
    }

    /// `params` as `T`; `None` when they do not have its shape.
    pub fn parse<T: serde::de::DeserializeOwned>(params: &serde_json::Value) -> Option<T> {
        T::deserialize(params).ok()
    }
}

/// Argument of `eol.server.addIgnore`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddIgnoreArgs {
    pub folder_uri: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub product: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cycle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub reason: Option<String>,
}

/// `Partial<Record<'red' | 'yellow' | 'orange', Severity>>`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeverityOverride {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub red: Option<Severity>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub yellow: Option<Severity>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub orange: Option<Severity>,
}

/// `initializationOptions` / the `eol` section of `workspace/didChangeConfiguration`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplaySettings {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub severity: Option<SeverityOverride>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub offline: Option<bool>,
}

impl DisplaySettings {
    /// Lenient read of client JSON: a field with the wrong type (or an unknown severity) is
    /// ignored rather than failing the whole object.
    pub fn from_json(v: &Value) -> DisplaySettings {
        let severity = v.get("severity").filter(|s| s.is_object()).map(|s| {
            let get = |k: &str| {
                s.get(k)
                    .and_then(|x| serde_json::from_value::<Severity>(x.clone()).ok())
            };
            SeverityOverride {
                red: get("red"),
                yellow: get("yellow"),
                orange: get("orange"),
            }
        });
        DisplaySettings {
            severity,
            offline: v.get("offline").and_then(Value::as_bool),
        }
    }
}

/// `Diagnostic.data` for an inventory finding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticData {
    pub item_id: String,
    pub folder_uri: String,
    pub tier: Tier,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub product: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cycle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeDescription {
    pub href: String,
}

/// LSP `DiagnosticSeverity`.
pub mod severity {
    pub const ERROR: u8 = 1;
    pub const WARNING: u8 = 2;
    pub const INFORMATION: u8 = 3;
    pub const HINT: u8 = 4;
}

/// LSP `Diagnostic`, as the TS server built it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub range: Range,
    pub severity: u8,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub code_description: Option<CodeDescription>,
    pub source: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub data: Option<DiagnosticData>,
}

/// LSP `MessageType`.
pub mod message_type {
    pub const ERROR: u8 = 1;
    pub const WARNING: u8 = 2;
}

/// One JSON-RPC message as wire JSON (with `"jsonrpc": "2.0"`), for transports that carry text
/// (the WASM worker).
pub fn message_to_json(msg: &Message) -> String {
    let mut v = serde_json::to_value(msg).expect("LSP messages serialise");
    if let Value::Object(m) = &mut v {
        m.insert("jsonrpc".into(), Value::String("2.0".into()));
    }
    v.to_string()
}

/// Parse one JSON-RPC message (the `jsonrpc` member is ignored).
pub fn message_from_json(json: &str) -> Result<Message, serde_json::Error> {
    serde_json::from_str(json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_round_trip() {
        let m = message_from_json(r#"{"jsonrpc":"2.0","id":1,"method":"eol/inventory"}"#).unwrap();
        assert!(matches!(&m, Message::Request(r) if r.method == "eol/inventory"));
        let back: Value = serde_json::from_str(&message_to_json(&m)).unwrap();
        assert_eq!(
            back,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "eol/inventory" })
        );
        let n =
            message_from_json(r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#).unwrap();
        assert!(matches!(n, Message::Notification(_)));
        assert!(message_from_json("{").is_err());
    }

    #[test]
    fn display_settings_are_read_leniently() {
        let d = DisplaySettings::from_json(
            &json!({ "offline": true, "severity": { "red": "hint", "yellow": "loud", "orange": 3 } }),
        );
        assert_eq!(d.offline, Some(true));
        let s = d.severity.unwrap();
        assert_eq!(
            (s.red, s.yellow, s.orange),
            (Some(Severity::Hint), None, None)
        );
        assert_eq!(
            DisplaySettings::from_json(&Value::Null),
            DisplaySettings::default()
        );
        assert_eq!(
            DisplaySettings::from_json(&json!({ "offline": "yes" })).offline,
            None
        );
    }

    #[test]
    fn catalog_info_omits_absent_fields() {
        let c = CatalogInfo {
            stale: false,
            error: Some("x".into()),
            ..CatalogInfo::default()
        };
        assert_eq!(
            serde_json::to_value(c).unwrap(),
            json!({ "stale": false, "error": "x" })
        );
    }
}
