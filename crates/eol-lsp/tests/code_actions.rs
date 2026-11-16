//! Port of `packages/cli/test/lsp/code-actions.test.ts`.

mod common;

use std::cell::RefCell;
use std::sync::Arc;

use common::*;
use eol_core::config::append::{append_ignore, AddIgnoreArgs as RuleArgs};
use eol_core::engine::has_inline_ignore;
use eol_core::host::{Host, MemoryHost};
use eol_lsp::code_actions::{code_actions_for, comment_prefix_for};
use eol_lsp::commands::{execute_add_ignore, read_config_text};
use eol_lsp::protocol::AddIgnoreArgs;
use serde_json::{json, Value};

const CHANGED: &str = "eol/inventoryChanged";

fn data() -> Value {
    json!({ "itemId": "x", "folderUri": "file:///r", "product": "python", "cycle": "3.8", "tier": "red", "file": "Dockerfile", "link": "https://endoflife.date/python" })
}

fn mk_diag(line: u32, patch: Value) -> Value {
    let mut d = data();
    for (k, v) in patch.as_object().unwrap() {
        if v.is_null() {
            d.as_object_mut().unwrap().remove(k);
        } else {
            d[k] = v.clone();
        }
    }
    json!({
        "range": { "start": { "line": line, "character": 0 }, "end": { "line": line, "character": 2147483647 } },
        "severity": 1, "source": "eol-scan", "code": "EOL001", "message": "python 3.8 is EOL", "data": d,
    })
}

fn red() -> Value {
    mk_diag(0, json!({}))
}

fn titles(a: &[Value]) -> Vec<String> {
    a.iter()
        .map(|x| x["title"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn offers_three_actions_for_an_eol_diagnostic_in_a_dockerfile() {
    let a = code_actions_for(&[red()], "file:///r/Dockerfile", "FROM python:3.8\n");
    assert_eq!(
        titles(&a),
        [
            "Ignore python 3.8 in .eolrc.toml",
            "Add eol-ignore comment",
            "Open python on endoflife.date"
        ]
    );
    assert_eq!(
        a[0],
        json!({ "title": "Ignore python 3.8 in .eolrc.toml", "kind": "quickfix", "diagnostics": [red()],
                "command": { "title": "Ignore python 3.8 in .eolrc.toml", "command": "eol.server.addIgnore",
                             "arguments": [{ "folderUri": "file:///r", "product": "python", "cycle": "3.8" }] } })
    );
    assert_eq!(
        a[1]["edit"]["changes"]["file:///r/Dockerfile"],
        json!([{ "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } }, "newText": "# eol-ignore\n" }])
    );
    assert_eq!(a[1]["kind"], "quickfix");
    assert_eq!(a[1]["diagnostics"], json!([red()]));
    assert_eq!(
        a[2]["command"],
        json!({ "title": "Open python on endoflife.date", "command": "eol.server.openUrl", "arguments": ["https://endoflife.date/python"] })
    );
}

#[test]
fn ignore_title_without_cycle_and_open_title_without_product() {
    let a = code_actions_for(
        &[mk_diag(0, json!({ "cycle": null }))],
        "file:///r/.nvmrc",
        "16\n",
    );
    assert_eq!(a[0]["title"], "Ignore python in .eolrc.toml");
    assert_eq!(
        a[0]["command"]["arguments"],
        json!([{ "folderUri": "file:///r", "product": "python" }])
    );
    let a = code_actions_for(
        &[mk_diag(0, json!({ "product": null }))],
        "file:///r/.nvmrc",
        "16\n",
    );
    assert_eq!(titles(&a), ["Open product on endoflife.date"]);
}

#[test]
fn preserves_indentation_of_the_target_line_for_the_comment() {
    let text = "services:\n  app:\n    image: python:3.8\n";
    let a = code_actions_for(&[mk_diag(2, json!({}))], "file:///r/compose.yml", text);
    let edit = &a
        .iter()
        .find(|x| x["title"] == "Add eol-ignore comment")
        .unwrap()["edit"]["changes"]["file:///r/compose.yml"];
    assert_eq!(
        *edit,
        json!([{ "range": { "start": { "line": 2, "character": 0 }, "end": { "line": 2, "character": 0 } }, "newText": "    # eol-ignore\n" }])
    );
}

#[test]
fn indentation_on_crlf_non_ascii_files() {
    let text = "# 😀 ü\r\nservices:\r\n\t  app😀:\r\n";
    let a = code_actions_for(&[mk_diag(2, json!({}))], "file:///r/comp%C3%BCse.yml", text);
    let edit = &a
        .iter()
        .find(|x| x["title"] == "Add eol-ignore comment")
        .unwrap()["edit"]["changes"]["file:///r/comp%C3%BCse.yml"];
    assert_eq!(edit[0]["newText"], "\t  # eol-ignore\n");
    assert_eq!(
        edit[0]["range"]["start"],
        json!({ "line": 2, "character": 0 })
    );
}

#[test]
fn generated_comments_are_recognised_by_the_core_inline_ignore_parser() {
    let text = "<Project>\n  <TargetFramework>netcoreapp3.1</TargetFramework>\n</Project>\n";
    let a = code_actions_for(&[mk_diag(1, json!({}))], "file:///r/x.csproj", text);
    let edit = &a
        .iter()
        .find(|x| x["title"] == "Add eol-ignore comment")
        .unwrap()["edit"]["changes"]["file:///r/x.csproj"][0];
    assert_eq!(edit["newText"], "  <!-- eol-ignore -->\n");
    let mut lines: Vec<&str> = text.split('\n').collect();
    let nt = edit["newText"]
        .as_str()
        .unwrap()
        .trim_end_matches('\n')
        .to_string();
    lines.insert(1, &nt);
    assert!(has_inline_ignore(&lines.join("\n"), 2));
}

#[test]
fn no_comment_action_for_package_json_lockfiles() {
    let a = code_actions_for(&[red()], "file:///r/package.json", "{}");
    assert!(!titles(&a).contains(&"Add eol-ignore comment".to_string()));
}

#[test]
fn returns_nothing_for_diagnostics_that_are_not_eol_scan_items() {
    let mut other = red();
    other["source"] = json!("other");
    let mut no_data = red();
    no_data.as_object_mut().unwrap().remove("data");
    assert!(code_actions_for(&[other, no_data], "file:///r/Dockerfile", "x").is_empty());
    assert!(code_actions_for(&[], "file:///r/Dockerfile", "x").is_empty());
}

#[test]
fn omits_the_open_action_without_a_link() {
    let a = code_actions_for(
        &[mk_diag(0, json!({ "link": null }))],
        "file:///r/Dockerfile",
        "x",
    );
    assert!(!titles(&a).iter().any(|t| t.starts_with("Open")));
}

#[test]
fn comment_prefix_for_cases() {
    let cases: [(&str, Option<&str>); 13] = [
        ("Dockerfile", Some("#")),
        ("a.yml", Some("#")),
        ("main.tf", Some("#")),
        (".nvmrc", None),
        ("x.csproj", Some("<!--")),
        ("devcontainer.json", Some("//")),
        ("build.gradle.kts", Some("//")),
        (".tool-versions", Some("#")),
        ("package.json", None),
        ("yarn.lock", None),
        ("Containerfile.prod", Some("#")),
        ("api.Dockerfile", Some("#")),
        ("dir/Dockerfiles", None),
    ];
    for (p, open) in cases {
        assert_eq!(comment_prefix_for(p).map(|c| c.open), open, "{p}");
    }
    assert_eq!(comment_prefix_for("a/x.XML").map(|c| c.close), Some("-->"));
}

/// A `ConfigFs` over a memory host recording writes.
struct MemFs {
    host: MemoryHost,
    writes: RefCell<Vec<(String, String)>>,
}

impl MemFs {
    fn new(files: &[(&str, &str)]) -> MemFs {
        let mut host = MemoryHost::new();
        for (p, t) in files {
            host.add_file(p, t);
        }
        MemFs {
            host,
            writes: RefCell::new(vec![]),
        }
    }
    fn run(&self, args: &AddIgnoreArgs) -> Result<String, String> {
        execute_add_ignore(args, &self.host, &|p: &str, s: &str| {
            self.writes.borrow_mut().push((p.into(), s.into()));
            Ok(())
        })
    }
}

fn args() -> AddIgnoreArgs {
    AddIgnoreArgs {
        folder_uri: "file:///nonexistent-eol-root".into(),
        product: Some("python".into()),
        cycle: Some("3.8".into()),
        ..AddIgnoreArgs::default()
    }
}

fn rule() -> RuleArgs {
    RuleArgs {
        product: Some("python".into()),
        cycle: Some("3.8".into()),
        ..RuleArgs::default()
    }
}

#[test]
fn execute_add_ignore_appends_to_an_existing_config() {
    let existing = "[[ignore]]\nproduct = \"node\"\n";
    let fs = MemFs::new(&[("/nonexistent-eol-root/.eolrc.toml", existing)]);
    let path = fs.run(&args()).unwrap();
    assert_eq!(path, "/nonexistent-eol-root/.eolrc.toml");
    assert_eq!(
        *fs.writes.borrow(),
        [(path, append_ignore(existing, &rule()))]
    );
}

#[test]
fn execute_add_ignore_creates_a_config_at_the_folder_root_when_none_exists() {
    let fs = MemFs::new(&[]);
    let path = fs.run(&args()).unwrap();
    assert_eq!(path, "/nonexistent-eol-root/.eolrc.toml");
    assert_eq!(*fs.writes.borrow(), [(path, append_ignore("", &rule()))]);
}

#[test]
fn execute_add_ignore_uses_an_ancestor_config() {
    let fs = MemFs::new(&[("/nonexistent-eol-root/.eolrc.toml", "x = 1\n")]);
    let mut a = args();
    a.folder_uri = "file:///nonexistent-eol-root/sub%20dir".into();
    assert_eq!(fs.run(&a).unwrap(), "/nonexistent-eol-root/.eolrc.toml");
}

#[test]
fn a_read_error_other_than_enoent_fails_the_command_and_writes_nothing() {
    let mut fs = MemFs::new(&[]);
    fs.host.add_unreadable("/nonexistent-eol-root/.eolrc.toml");
    let e = fs.run(&args()).unwrap_err();
    assert!(e.contains("EACCES"), "{e}");
    assert!(fs.writes.borrow().is_empty());
}

#[test]
fn read_config_text_returns_none_only_for_a_missing_file_and_fails_otherwise() {
    let fs = Fs::new();
    fs.write("/d/c.toml", "x = 1\n");
    fs.write("/d/sub/y", "");
    assert_eq!(read_config_text(&fs, "/d/missing.toml"), Ok(None));
    assert_eq!(
        read_config_text(&fs, "/d/c.toml"),
        Ok(Some("x = 1\n".into()))
    );
    let e = read_config_text(&fs, "/d/sub").unwrap_err();
    assert!(e.starts_with("EISDIR"), "{e}");
    let _ = fs.read_file("/d/c.toml");
}

// ---- handlers over the LSP connection ----

#[test]
fn text_document_code_action_returns_actions_for_an_eol_diagnostic_and_empty_otherwise() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/ca");
    let c = start(Opts {
        root_uri: Some(uri("/ws/ca")),
        fs,
        ..Opts::default()
    });
    let nvmrc = uri("/ws/ca/.nvmrc");
    let diag = c.next_diagnostics(&nvmrc)[0].clone();
    let range = diag["range"].clone();
    let actions = c
        .request("textDocument/codeAction", json!({ "textDocument": { "uri": nvmrc }, "range": range, "context": { "diagnostics": [diag] } }))
        .unwrap();
    assert!(actions[0]["title"].as_str().unwrap().starts_with("Ignore "));
    let none = c
        .request("textDocument/codeAction", json!({ "textDocument": { "uri": nvmrc }, "range": range, "context": { "diagnostics": [] } }))
        .unwrap();
    assert_eq!(none, json!([]));
}

#[test]
fn code_action_reads_indentation_from_the_host_file() {
    let fs = Fs::new();
    fs.write(
        "/ws/i/compose.yml",
        "services:\r\n  db:\r\n    image: postgres:9.6\r\n",
    );
    let c = start(Opts {
        root_uri: Some(uri("/ws/i")),
        fs,
        ..Opts::default()
    });
    let u = uri("/ws/i/compose.yml");
    let diag = c.next_diagnostics(&u)[0].clone();
    let actions = c
        .request("textDocument/codeAction", json!({ "textDocument": { "uri": u }, "range": diag["range"], "context": { "diagnostics": [diag] } }))
        .unwrap();
    let a = actions
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["title"] == "Add eol-ignore comment")
        .unwrap();
    assert_eq!(a["edit"]["changes"][&u][0]["newText"], "    # eol-ignore\n");
}

#[test]
fn eol_server_add_ignore_writes_the_config_and_rescans_the_folder() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/ai");
    let c = start(Opts {
        root_uri: Some(uri("/ws/ai")),
        fs,
        ..Opts::default()
    });
    let nvmrc = uri("/ws/ai/.nvmrc");
    let diag = c.next_diagnostics(&nvmrc)[0].clone();
    assert_eq!(diag["code"], "EOL001");
    let d = &diag["data"];
    c.next_notification(CHANGED);
    let res = c
        .execute(
            "eol.server.addIgnore",
            json!([{ "folderUri": uri("/ws/ai"), "product": d["product"], "cycle": d["cycle"] }]),
        )
        .unwrap();
    assert_eq!(res, "/ws/ai/.eolrc.toml");
    assert!(c
        .fs
        .read("/ws/ai/.eolrc.toml")
        .unwrap()
        .contains(&format!("product = \"{}\"", d["product"].as_str().unwrap())));
    assert_eq!(c.next_diagnostics(&nvmrc), Vec::<Value>::new());
}

#[test]
fn add_ignore_matches_the_folder_ignoring_trailing_slashes() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/ts");
    let c = start(Opts {
        root_uri: Some(uri("/ws/ts")),
        fs,
        ..Opts::default()
    });
    c.next_notification(CHANGED);
    c.execute(
        "eol.server.addIgnore",
        json!([{ "folderUri": format!("{}/", uri("/ws/ts")), "product": "nodejs" }]),
    )
    .unwrap();
    c.next_notification(CHANGED);
}

#[test]
fn add_ignore_without_folder_uri_is_invalid_params() {
    let c = start(Opts::default());
    let e = c
        .execute("eol.server.addIgnore", json!([{ "product": "x" }]))
        .unwrap_err();
    assert_eq!(e.code, -32602);
    assert_eq!(
        e.message,
        "eol.server.addIgnore requires a folderUri argument"
    );
    let e = c.execute("eol.server.addIgnore", Value::Null).unwrap_err();
    assert_eq!(e.code, -32602);
}

#[test]
fn add_ignore_read_failure_is_an_internal_error_and_writes_nothing() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/e");
    fs.unreadable("/ws/e/.eolrc.toml");
    let c = start(Opts {
        root_uri: Some(uri("/ws/e")),
        fs,
        ..Opts::default()
    });
    let e = c
        .execute(
            "eol.server.addIgnore",
            json!([{ "folderUri": uri("/ws/e"), "product": "nodejs" }]),
        )
        .unwrap_err();
    assert_eq!(e.code, -32603);
    assert!(
        e.message
            .starts_with("Request workspace/executeCommand failed with message: EACCES"),
        "{}",
        e.message
    );
}

#[test]
fn eol_server_open_url_calls_window_show_document_with_external_true() {
    let c = start(Opts::default());
    assert_eq!(
        c.execute(
            "eol.server.openUrl",
            json!(["https://endoflife.date/python"])
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        c.next_show_document(),
        json!({ "uri": "https://endoflife.date/python", "external": true })
    );
}

#[test]
fn open_url_without_a_string_is_invalid_params() {
    let c = start(Opts::default());
    let e = c.execute("eol.server.openUrl", json!([3])).unwrap_err();
    assert_eq!(e.code, -32602);
    assert_eq!(e.message, "eol.server.openUrl requires a URL argument");
}

#[test]
fn eol_server_refresh_forces_catalog_refresh_then_rescans() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/rf");
    let c = start(Opts {
        root_uri: Some(uri("/ws/rf")),
        fs,
        load_catalog: Some(Arc::new(ok_catalog)),
        ..Opts::default()
    });
    c.next_diagnostics(&uri("/ws/rf/.nvmrc"));
    c.next_notification(CHANGED);
    assert_eq!(
        c.loads
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.refresh)
            .collect::<Vec<_>>(),
        [false]
    );
    c.execute("eol.server.refresh", Value::Null).unwrap();
    assert!(c.loads.lock().unwrap()[1].refresh);
    assert!(!c.next_diagnostics(&uri("/ws/rf/.nvmrc")).is_empty());
    c.next_notification(CHANGED);
}

#[test]
fn eol_server_rescan_rescans_without_forcing_a_refresh() {
    let fs = Fs::new();
    fs.mount("basic", "/ws/rs");
    let c = start(Opts {
        root_uri: Some(uri("/ws/rs")),
        fs,
        ..Opts::default()
    });
    c.next_diagnostics(&uri("/ws/rs/.nvmrc"));
    c.next_notification(CHANGED);
    c.fs.write("/ws/rs/.nvmrc", "24\n");
    c.execute("eol.server.rescan", Value::Null).unwrap();
    assert_eq!(
        c.next_diagnostics(&uri("/ws/rs/.nvmrc")),
        Vec::<Value>::new()
    );
    assert_eq!(c.loads.lock().unwrap().len(), 1);
}

#[test]
fn an_unknown_command_returns_an_error_response() {
    let c = start(Opts::default());
    let e = c.execute("eol.server.nope", Value::Null).unwrap_err();
    assert_eq!(e.code, -32601);
    assert!(e.message.contains("Unknown command: eol.server.nope"));
}

#[test]
fn a_failed_publish_is_logged_and_the_next_publish_goes_out() {
    // Port of "a rejected sendDiagnostics is not an unhandled rejection": the output callback's error
    // is logged (window/logMessage) and later publishes still go out.
    let fs = Fs::new();
    fs.mount("basic", "/ws/rj");
    let c = start(Opts {
        root_uri: Some(uri("/ws/rj")),
        fs,
        fail_publish_once: Some("simulated rejected publish".into()),
        ..Opts::default()
    });
    c.next_notification(CHANGED);
    let log = c.next_notification("window/logMessage");
    assert!(log["message"]
        .as_str()
        .unwrap()
        .starts_with("eol-scan: publishing diagnostics for file:///ws/rj/"));
    c.execute("eol.server.rescan", Value::Null).unwrap();
    assert!(!c
        .next_diagnostics(&uri("/ws/rj/.python-version"))
        .is_empty());
}
