//! Port of `packages/cli/test/lsp/server.test.ts`, plus Rust-port additions.

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use common::*;
use eol_lsp::CatalogLoad;
use serde_json::{json, Value};

const ERROR: u64 = 1;
const WARNING: u64 = 2;
const HINT: u64 = 4;
const CHANGED: &str = "eol/inventoryChanged";

fn basic(fs: &Fs, at: &str) -> String {
    fs.mount("basic", at)
}

fn start_basic(at: &str, opts: Opts) -> TestClient {
    basic(&opts.fs, at);
    start(Opts {
        root_uri: Some(uri(at)),
        ..opts
    })
}

#[test]
fn publishes_diagnostics_for_the_workspace_after_initialized() {
    let c = start_basic(
        "/ws/basic",
        Opts {
            init_options: json!({ "offline": true }),
            ..Opts::default()
        },
    );
    let diag = c.next_diagnostics(&uri("/ws/basic/.nvmrc"));
    assert_eq!(diag[0]["code"], "EOL001");
    assert_eq!(diag[0]["severity"], ERROR);
    // initializationOptions.offline reaches the catalog load.
    assert!(c.loads.lock().unwrap()[0].offline);
}

#[test]
fn initialize_advertises_the_ts_capabilities() {
    let c = start(Opts::default());
    assert_eq!(
        c.initialize_result,
        json!({ "capabilities": {
            "textDocumentSync": 0,
            "codeActionProvider": true,
            "executeCommandProvider": { "commands": [
                "eol.server.refresh", "eol.server.rescan", "eol.server.addIgnore", "eol.server.openUrl"
            ] },
            "workspace": { "workspaceFolders": { "supported": true, "changeNotifications": true } },
        } })
    );
}

#[test]
fn registers_file_watchers_when_the_client_supports_dynamic_registration() {
    let c = start_basic("/ws/basic", Opts::default());
    let reg = c.next_server_request("client/registerCapability");
    let r = &reg["registrations"][0];
    assert_eq!(r["method"], "workspace/didChangeWatchedFiles");
    let globs: Vec<&str> = r["registerOptions"]["watchers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["globPattern"].as_str().unwrap())
        .collect();
    assert!(globs.contains(&"**/.nvmrc"), "{globs:?}");
    assert_eq!(globs.last(), Some(&"**/.eolrc.toml"));
    let unique: std::collections::BTreeSet<_> = globs.iter().collect();
    assert_eq!(unique.len(), globs.len());
}

#[test]
fn eol_inventory_returns_folders_and_catalog_info() {
    let c = start_basic("/ws/basic", Opts::default());
    c.next_diagnostics(&uri("/ws/basic/.nvmrc"));
    let inv = c.inventory();
    let files: Vec<&Value> = inv["folders"][0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| &i["file"])
        .collect();
    assert!(files.contains(&&json!(".nvmrc")));
    assert_eq!(inv["folders"][0]["uri"], uri("/ws/basic"));
    assert_eq!(inv["folders"][0]["name"], "root");
    assert!(inv["folders"][0].get("configPath").is_none());
    assert_eq!(
        inv["catalog"],
        json!({ "fetchedAt": FETCHED_AT, "stale": false })
    );
}

#[test]
fn rescans_on_watched_file_change_debounced() {
    let c = start_basic("/ws/d", Opts::default());
    let nvmrc = uri("/ws/d/.nvmrc");
    assert_eq!(c.next_diagnostics(&nvmrc)[0]["code"], "EOL001");
    c.next_notification(CHANGED); // initial scan

    c.fs.write("/ws/d/.nvmrc", "24\n");
    let change = json!({ "changes": [{ "uri": nvmrc, "type": 2 }] });
    c.notify("workspace/didChangeWatchedFiles", change.clone());
    c.clock.advance(5);
    c.notify("workspace/didChangeWatchedFiles", change);
    c.inventory(); // both notifications handled
    c.clock.advance(20);

    assert_eq!(c.next_diagnostics(&nvmrc), Vec::<Value>::new());
    c.next_notification(CHANGED);
    // Give an (incorrect) second debounce timer room to fire, then flush with a round trip.
    c.clock.advance(20);
    c.inventory();
    assert_eq!(c.pending_notifications(CHANGED), 0);
}

#[test]
fn many_changes_in_one_notification_start_one_debounce_timer_per_folder() {
    let c = start_basic("/ws/m", Opts::default());
    let nvmrc = uri("/ws/m/.nvmrc");
    c.next_diagnostics(&nvmrc);
    c.next_notification(CHANGED);
    c.inventory();
    let before = c.clock.pending();

    let changes: Vec<Value> = (0..5_000)
        .map(|i| json!({ "uri": uri(&format!("/ws/m/f{i}.txt")), "type": 1 }))
        .collect();
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": changes }),
    );
    c.inventory();
    assert_eq!(c.clock.pending(), before + 1);

    c.clock.advance(20);
    c.next_notification(CHANGED);
    c.inventory();
    assert_eq!(c.pending_notifications(CHANGED), 0);
}

#[test]
fn clears_diagnostics_for_files_that_no_longer_have_findings() {
    let c = start_basic("/ws/c", Opts::default());
    let nvmrc = uri("/ws/c/.nvmrc");
    assert!(!c.next_diagnostics(&nvmrc).is_empty());
    c.next_notification(CHANGED);

    c.fs.write("/ws/c/.nvmrc", "24\n");
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": nvmrc, "type": 2 }] }),
    );
    c.inventory();
    c.clock.advance(20);
    assert_eq!(c.next_diagnostics(&nvmrc), Vec::<Value>::new());
    assert!(!has_red_nvmrc(&c.inventory()));
}

#[test]
fn multi_root_each_folder_uses_its_own_eolrc() {
    let fs = Fs::new();
    basic(&fs, "/ws/a");
    basic(&fs, "/ws/b");
    fs.write(
        "/ws/a/.eolrc.toml",
        "[[ignore]]\nproduct = \"nodejs\"\nreason = \"pinned for legacy build\"\n",
    );
    let c = start(Opts {
        folders: vec![(uri("/ws/a"), "a".into()), (uri("/ws/b"), "b".into())],
        fs,
        ..Opts::default()
    });
    assert_eq!(
        c.next_diagnostics(&uri("/ws/b/.nvmrc"))[0]["code"],
        "EOL001"
    );
    c.next_notification(CHANGED);
    let inv = c.inventory();
    let folder = |u: &str| {
        inv["folders"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["uri"] == u)
            .unwrap()
            .clone()
    };
    let (fa, fb) = (folder(&uri("/ws/a")), folder(&uri("/ws/b")));
    assert_eq!(fa["configPath"], "/ws/a/.eolrc.toml");
    assert!(fb.get("configPath").is_none());
    let nv = |f: &Value| {
        f["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["file"] == ".nvmrc")
            .unwrap()
            .clone()
    };
    assert_eq!(nv(&fa)["ignoredBy"]["kind"], "config");
    assert!(nv(&fb).get("ignoredBy").is_none());
}

#[test]
fn invalid_eolrc_gives_a_diagnostic_on_the_config_file_and_defaults_are_used() {
    let fs = Fs::new();
    fs.mount("bad-config", "/ws/bad");
    let c = start(Opts {
        root_uri: Some(uri("/ws/bad")),
        fs,
        ..Opts::default()
    });
    let cfg = c.next_diagnostics(&uri("/ws/bad/.eolrc.toml"));
    assert_eq!(cfg[0]["severity"], ERROR);
    assert_eq!(cfg[0]["source"], "eol-scan");
    let nv = c.next_diagnostics(&uri("/ws/bad/.nvmrc"));
    assert_eq!(nv[0]["code"], "EOL001"); // defaults applied
    assert_eq!(
        c.inventory()["folders"][0]["configPath"],
        "/ws/bad/.eolrc.toml"
    );
}

#[test]
fn catalog_unavailable_gives_show_message_error_and_inventory_catalog_error() {
    let failing: LoadFn =
        Arc::new(|_| Err("No cached catalog and the network is unreachable".to_string()));
    let c = start_basic(
        "/ws/basic",
        Opts {
            load_catalog: Some(failing),
            ..Opts::default()
        },
    );
    let msg = c.next_notification("window/showMessage");
    assert_eq!(msg["type"], 1);
    assert!(msg["message"]
        .as_str()
        .unwrap()
        .contains("No cached catalog"));
    let inv = c.inventory();
    assert!(inv["catalog"]["error"]
        .as_str()
        .unwrap()
        .contains("No cached catalog"));
    assert_eq!(inv["catalog"]["stale"], false);
    assert_eq!(inv["folders"][0]["items"], json!([]));
}

#[test]
fn display_severity_override_via_did_change_configuration_republishes() {
    let nvmrc = uri("/ws/basic/.nvmrc");
    let c = start_basic("/ws/basic", Opts::default());
    assert_eq!(c.next_diagnostics(&nvmrc)[0]["severity"], ERROR);
    c.notify(
        "workspace/didChangeConfiguration",
        json!({ "settings": { "eol": { "severity": { "red": "warning" } } } }),
    );
    let next = c.next_diagnostics(&nvmrc);
    assert_eq!(next[0]["severity"], WARNING);
    assert_eq!(next[0]["code"], "EOL001");
}

#[test]
fn rechecks_catalog_when_ttl_expires() {
    let calls = Arc::new(AtomicUsize::new(0));
    let stub: LoadFn = {
        let calls = calls.clone();
        Arc::new(move |_| {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(CatalogLoad {
                raw: fixture_catalog(),
                fetched_at: if n == 1 {
                    FETCHED_AT.into()
                } else {
                    "2026-10-19T06:00:00.000Z".into()
                },
                stale: false,
                warning: None,
            })
        })
    };
    let c = start_basic(
        "/ws/basic",
        Opts {
            load_catalog: Some(stub),
            catalog_check_ms: Some(30),
            ..Opts::default()
        },
    );
    c.next_notification(CHANGED); // initial scan
    c.inventory();
    c.clock.advance(30);
    c.next_notification(CHANGED); // rescan because fetchedAt changed
    assert!(calls.load(Ordering::SeqCst) >= 2);
    assert_eq!(
        c.inventory()["catalog"]["fetchedAt"],
        "2026-10-19T06:00:00.000Z"
    );
    // An unchanged fetchedAt does not rescan.
    c.clock.advance(30);
    c.inventory();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(c.pending_notifications(CHANGED), 0);
}

#[test]
fn recovers_when_a_publish_fails_a_later_rescan_still_publishes() {
    let c = start_basic(
        "/ws/r",
        Opts {
            fail_publish_once: Some("simulated publish failure".into()),
            ..Opts::default()
        },
    );
    let nvmrc = uri("/ws/r/.nvmrc");
    // The initial publish failed once (first diagnostics lost); the server must stay alive and usable.
    c.next_notification(CHANGED);
    let log = c.next_notification("window/logMessage");
    assert_eq!(log["type"], 1);
    assert!(log["message"]
        .as_str()
        .unwrap()
        .contains("simulated publish failure"));
    c.fs.write("/ws/r/.nvmrc", "24\n");
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": nvmrc, "type": 2 }] }),
    );
    c.inventory();
    c.clock.advance(20);
    c.next_notification(CHANGED);
    assert!(!has_red_nvmrc(&c.inventory()));
    // diagnostics for the other file in the folder were published by the recovered rescan
    assert!(!c.next_diagnostics(&uri("/ws/r/.python-version")).is_empty());
}

#[test]
fn merges_severity_overrides_across_did_change_configuration_calls() {
    let nvmrc = uri("/ws/basic/.nvmrc");
    let py = uri("/ws/basic/.python-version");
    let c = start_basic("/ws/basic", Opts::default());
    c.next_diagnostics(&nvmrc);
    c.next_diagnostics(&py);
    c.notify(
        "workspace/didChangeConfiguration",
        json!({ "settings": { "eol": { "severity": { "red": "hint" } } } }),
    );
    assert_eq!(c.next_diagnostics(&nvmrc)[0]["severity"], HINT);
    c.next_diagnostics(&py);
    c.notify(
        "workspace/didChangeConfiguration",
        json!({ "settings": { "eol": { "severity": { "orange": "error" } } } }),
    );
    assert_eq!(c.next_diagnostics(&nvmrc)[0]["severity"], HINT); // red override kept
    assert_eq!(c.next_diagnostics(&py)[0]["severity"], ERROR);
}

#[test]
fn did_change_configuration_without_eol_settings_is_ignored() {
    let nvmrc = uri("/ws/basic/.nvmrc");
    let c = start_basic("/ws/basic", Opts::default());
    c.next_diagnostics(&nvmrc);
    c.notify(
        "workspace/didChangeConfiguration",
        json!({ "settings": null }),
    );
    c.notify(
        "workspace/didChangeConfiguration",
        json!({ "settings": { "other": 1 } }),
    );
    c.inventory();
    assert!(c.next_diagnostics_within(&nvmrc, 50).is_err());
}

#[test]
fn a_timed_out_wait_does_not_consume_the_next_matching_message() {
    let c = start_basic("/ws/t", Opts::default());
    let nvmrc = uri("/ws/t/.nvmrc");
    c.next_diagnostics(&nvmrc);
    c.next_notification(CHANGED);
    let e = c.next_notification_within(CHANGED, 30).unwrap_err();
    assert!(e.contains("timed out"), "{e}");
    c.fs.write("/ws/t/.nvmrc", "24\n");
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": nvmrc, "type": 2 }] }),
    );
    c.inventory();
    c.clock.advance(20);
    // The abandoned waiter must not have swallowed this one.
    c.next_notification(CHANGED);
}

// ---- Rust-port additions ----

#[test]
fn stale_cached_catalog_still_yields_diagnostics_and_reports_stale() {
    let stale: LoadFn = Arc::new(|_| {
        Ok(CatalogLoad {
            raw: fixture_catalog(),
            fetched_at: "2026-09-01T00:00:00.000Z".into(),
            stale: true,
            warning: Some("Using cached catalog from 2026-09-01; refresh failed".into()),
        })
    });
    let c = start_basic(
        "/ws/basic",
        Opts {
            load_catalog: Some(stale),
            ..Opts::default()
        },
    );
    assert_eq!(
        c.next_diagnostics(&uri("/ws/basic/.nvmrc"))[0]["code"],
        "EOL001"
    );
    let inv = c.inventory();
    assert_eq!(
        inv["catalog"],
        json!({
            "fetchedAt": "2026-09-01T00:00:00.000Z",
            "stale": true,
            "warning": "Using cached catalog from 2026-09-01; refresh failed",
        })
    );
    assert!(has_red_nvmrc(&inv));
}

#[test]
fn failing_refresh_with_a_catalog_keeps_serving_it_and_records_a_warning() {
    let calls = Arc::new(AtomicUsize::new(0));
    let stub: LoadFn = {
        let calls = calls.clone();
        Arc::new(move |r| {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                ok_catalog(r)
            } else {
                Err("getaddrinfo ENOTFOUND endoflife.date".into())
            }
        })
    };
    let c = start_basic(
        "/ws/basic",
        Opts {
            load_catalog: Some(stub),
            ..Opts::default()
        },
    );
    c.next_notification(CHANGED);
    c.execute("eol.server.refresh", Value::Null).unwrap();
    assert!(c.loads.lock().unwrap()[1].refresh);
    let inv = c.inventory();
    assert_eq!(
        inv["catalog"],
        json!({ "fetchedAt": FETCHED_AT, "stale": false, "warning": "getaddrinfo ENOTFOUND endoflife.date" })
    );
    assert!(has_red_nvmrc(&inv));
    assert_eq!(c.pending_notifications("window/showMessage"), 0);
}

#[test]
fn catalog_error_message_is_shown_once_until_it_changes() {
    let c = start_basic(
        "/ws/basic",
        Opts {
            load_catalog: Some(Arc::new(|_| Err("offline".to_string()))),
            ..Opts::default()
        },
    );
    c.next_notification("window/showMessage");
    c.execute("eol.server.refresh", Value::Null).unwrap();
    assert_eq!(c.pending_notifications("window/showMessage"), 0);
}

#[test]
fn a_malformed_file_is_a_scan_error_and_other_files_still_get_diagnostics() {
    let fs = Fs::new();
    basic(&fs, "/ws/m");
    fs.write(
        "/ws/m/pyproject.toml",
        "[project\nrequires-python = \">=3.8\"\n",
    );
    let c = start(Opts {
        root_uri: Some(uri("/ws/m")),
        fs,
        ..Opts::default()
    });
    assert_eq!(
        c.next_diagnostics(&uri("/ws/m/.nvmrc"))[0]["code"],
        "EOL001"
    );
    c.next_notification(CHANGED);
    let inv = c.inventory();
    let errors = inv["folders"][0]["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["file"], "pyproject.toml");
    assert!(!errors[0]["message"].as_str().unwrap().is_empty());
    assert!(has_red_nvmrc(&inv));
}

#[test]
fn ranges_are_utf16_on_non_ascii_crlf_files() {
    let fs = Fs::new();
    // `😀` is two UTF-16 code units (four UTF-8 bytes); CRLF line ends.
    fs.write(
        "/ws/u/docker-compose.yml",
        "services:\r\n  web:\r\n    image: \"python:3.8\" # 😀\r\n  db😀: {image: \"postgres:9.6\"}\r\n",
    );
    let c = start(Opts {
        root_uri: Some(uri("/ws/u")),
        fs,
        ..Opts::default()
    });
    let d = c.next_diagnostics(&uri("/ws/u/docker-compose.yml"));
    let py = d.iter().find(|x| x["data"]["product"] == "python").unwrap();
    assert_eq!(py["range"]["start"], json!({ "line": 2, "character": 12 }));
    let pg = d
        .iter()
        .find(|x| x["data"]["product"] == "postgresql")
        .unwrap();
    // `  db😀: {image: "` is 17 UTF-16 code units (19 UTF-8 bytes).
    assert_eq!(pg["range"]["start"]["line"], 3);
    assert_eq!(pg["range"]["start"]["character"], 17);
}

#[test]
fn config_syntax_error_column_is_utf16() {
    let fs = Fs::new();
    basic(&fs, "/ws/cfg");
    fs.write("/ws/cfg/.eolrc.toml", "# é😀\r\nreason = \"😀\" x\r\n");
    let c = start(Opts {
        root_uri: Some(uri("/ws/cfg")),
        fs,
        ..Opts::default()
    });
    let d = c.next_diagnostics(&uri("/ws/cfg/.eolrc.toml"));
    assert_eq!(d[0]["range"]["start"]["line"], 1);
    // `reason = "😀" ` is 14 UTF-16 code units (16 UTF-8 bytes).
    assert_eq!(d[0]["range"]["start"]["character"], 14);
    assert_eq!(d[0]["range"]["end"]["character"], 2147483647);
}

#[test]
fn config_is_found_in_an_ancestor_but_not_above_the_git_root() {
    let fs = Fs::new();
    basic(&fs, "/ws/repo/sub");
    fs.write("/ws/repo/.git", "gitdir: /elsewhere\n");
    fs.write(
        "/ws/repo/.eolrc.toml",
        "[[ignore]]\nproduct = \"nodejs\"\nreason = \"r\"\nuntil = 2099-01-01\n",
    );
    fs.write("/ws/.eolrc.toml", "cache_ttl_hours = 1\n");
    let c = start(Opts {
        root_uri: Some(uri("/ws/repo/sub")),
        fs,
        ..Opts::default()
    });
    c.next_notification(CHANGED);
    let inv = c.inventory();
    assert_eq!(inv["folders"][0]["configPath"], "/ws/repo/.eolrc.toml");
    assert_eq!(c.loads.lock().unwrap()[0].ttl_hours, 48.0);

    let fs = Fs::new();
    basic(&fs, "/w2/sub");
    fs.write("/w2/.eolrc.toml", "cache_ttl_hours = 1\n");
    let c = start(Opts {
        root_uri: Some(uri("/w2/sub")),
        fs,
        ..Opts::default()
    });
    c.next_notification(CHANGED);
    assert_eq!(c.inventory()["folders"][0]["configPath"], "/w2/.eolrc.toml");
    // The first folder's config drives the catalog load (TS `first.cacheTtlHours`).
    assert_eq!(c.loads.lock().unwrap()[0].ttl_hours, 1.0);
}

#[test]
fn workspace_folder_changes_clear_removed_and_scan_added_folders() {
    let fs = Fs::new();
    basic(&fs, "/ws/a");
    basic(&fs, "/ws/b");
    let c = start(Opts {
        root_uri: Some(uri("/ws/a")),
        fs,
        ..Opts::default()
    });
    assert!(!c.next_diagnostics(&uri("/ws/a/.nvmrc")).is_empty());
    c.next_notification(CHANGED);
    c.notify(
        "workspace/didChangeWorkspaceFolders",
        json!({ "event": {
            "added": [{ "uri": uri("/ws/b"), "name": "b" }],
            "removed": [{ "uri": uri("/ws/a"), "name": "root" }],
        } }),
    );
    assert_eq!(
        c.next_diagnostics(&uri("/ws/a/.nvmrc")),
        Vec::<Value>::new()
    );
    assert!(!c.next_diagnostics(&uri("/ws/b/.nvmrc")).is_empty());
    c.next_notification(CHANGED);
    let inv = c.inventory();
    let folders = inv["folders"].as_array().unwrap();
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0]["name"], "b");
}

#[test]
fn rootless_initialize_uses_root_uri_basename() {
    // workspaceFolders absent but rootUri set: the folder is named after the last URI segment.
    // Also exercises the plain `run_server(Connection, ..)` entry point.
    let fs = Fs::new();
    basic(&fs, "/ws/proj");
    let (server, client) = lsp_server::Connection::memory();
    let t = std::thread::spawn(move || {
        let deps = eol_lsp::ServerDeps {
            load_catalog: std::rc::Rc::new(|r| Box::pin(async move { ok_catalog(&r) })),
            sleep: std::rc::Rc::new(|ms| Box::pin(eol_lsp::sleep(ms))),
            today: std::rc::Rc::new(|| "2026-10-19".to_string()),
            write_file: std::rc::Rc::new(|_: &str, _: &str| Ok(())),
            debounce_ms: 20,
            catalog_check_ms: eol_lsp::DEFAULT_CATALOG_CHECK_MS,
        };
        eol_lsp::run_server(server, std::rc::Rc::new(fs), deps).unwrap();
    });
    use lsp_server::{Message, Notification, Request};
    client
        .sender
        .send(Message::Request(Request::new(
            1.into(),
            "initialize".into(),
            json!({ "processId": null, "rootUri": uri("/ws/proj"), "capabilities": {} }),
        )))
        .unwrap();
    client
        .sender
        .send(Message::Notification(Notification::new(
            "initialized".into(),
            json!({}),
        )))
        .unwrap();
    client
        .sender
        .send(Message::Request(Request::new(
            2.into(),
            "eol/inventory".into(),
            Value::Null,
        )))
        .unwrap();
    let mut name = None;
    while name.is_none() {
        if let Message::Response(r) = client.receiver.recv_timeout(TIMEOUT).unwrap() {
            if r.id == 2.into() {
                name = Some(r.result.unwrap()["folders"][0]["name"].clone());
            }
        }
    }
    assert_eq!(name.unwrap(), "proj");
    drop(client);
    t.join().unwrap();
}

#[test]
fn unknown_request_is_method_not_found() {
    let c = start(Opts::default());
    let e = c.request("eol/nope", Value::Null).unwrap_err();
    assert_eq!(e.code, -32601);
    assert_eq!(e.message, "Unhandled method eol/nope");
}

#[test]
fn shutdown_then_exit_ends_the_server_loop() {
    let c = start_basic("/ws/basic", Opts::default());
    c.next_notification(CHANGED);
    assert_eq!(c.request("shutdown", Value::Null).unwrap(), Value::Null);
    // Pending timers no longer rescan after shutdown.
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": uri("/ws/basic/.nvmrc"), "type": 2 }] }),
    );
    c.inventory();
    c.clock.advance(20);
    assert!(c.next_notification_within(CHANGED, 50).is_err());
    c.exit();
}

#[test]
fn real_native_sleep_drives_the_debounce() {
    let c = start_basic(
        "/ws/s",
        Opts {
            real_sleep: true,
            ..Opts::default()
        },
    );
    let nvmrc = uri("/ws/s/.nvmrc");
    assert!(!c.next_diagnostics(&nvmrc).is_empty());
    c.next_notification(CHANGED);
    c.fs.write("/ws/s/.nvmrc", "24\n");
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": nvmrc, "type": 2 }] }),
    );
    assert_eq!(c.next_diagnostics(&nvmrc), Vec::<Value>::new());
    c.next_notification(CHANGED);
    std::thread::sleep(Duration::from_millis(40));
    assert_eq!(c.pending_notifications(CHANGED), 0);
}

#[test]
fn watched_change_outside_every_folder_is_ignored() {
    let c = start_basic("/ws/basic", Opts::default());
    c.next_notification(CHANGED);
    c.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": [{ "uri": uri("/ws/basic-other/.nvmrc"), "type": 2 }] }),
    );
    c.inventory();
    assert_eq!(c.clock.pending(), 1); // only the catalog-check timer
}

/// A `Server` driven directly (no transport): exit handling and the exit-code flag.
fn bare_server() -> eol_lsp::Server {
    use std::rc::Rc;
    let deps = eol_lsp::ServerDeps {
        load_catalog: Rc::new(|r| Box::pin(async move { ok_catalog(&r) })),
        sleep: Rc::new(|_| Box::pin(std::future::pending())),
        today: Rc::new(|| "2026-10-19".to_string()),
        write_file: Rc::new(|_: &str, _: &str| Ok(())),
        debounce_ms: 20,
        catalog_check_ms: eol_lsp::DEFAULT_CATALOG_CHECK_MS,
    };
    // Spawned tasks are dropped: these tests only exercise synchronous handling.
    eol_lsp::Server::new(
        Rc::new(Fs::new()),
        deps,
        Rc::new(|_| Ok(())),
        Rc::new(|_| {}),
    )
}

#[test]
fn exit_without_shutdown_reports_shutdown_not_requested() {
    use lsp_server::{Message, Notification};
    let s = bare_server();
    let flow = s.handle(Message::Notification(Notification::new(
        "exit".into(),
        Value::Null,
    )));
    assert_eq!(flow, eol_lsp::Flow::Exit);
    // LSP: exit without a prior shutdown must end with exit code 1.
    assert!(!s.shutdown_requested());
}

#[test]
fn shutdown_then_exit_reports_shutdown_requested() {
    use lsp_server::{Message, Notification, Request};
    let s = bare_server();
    assert_eq!(
        s.handle(Message::Request(Request::new(
            1.into(),
            "shutdown".into(),
            Value::Null
        ))),
        eol_lsp::Flow::Continue
    );
    assert!(s.shutdown_requested());
    let flow = s.handle(Message::Notification(Notification::new(
        "exit".into(),
        Value::Null,
    )));
    assert_eq!(flow, eol_lsp::Flow::Exit);
    assert!(s.shutdown_requested());
}
