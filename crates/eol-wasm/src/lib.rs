//! The eol-scan language server compiled to WebAssembly for the VS Code extension.
//!
//! [`Server`] wraps [`eol_lsp::Server`] for a Node `worker_threads` worker (shape A of the Task 2
//! spike): the worker hands every incoming JSON-RPC message to [`Server::post_message`], outgoing
//! messages arrive on the `on_message` callback, and async work (catalog loading, timers) runs on
//! `wasm_bindgen_futures::spawn_local`. All I/O goes through a JS host object (see [`JsHost`]).
//!
//! `post_message` takes `&self` (the server uses interior mutability), so a JS callback that
//! re-enters `post_message` never trips wasm-bindgen's "recursive use of an object" check, and no
//! `RefCell` borrow is held while `on_message` runs.
//!
//! A panic is fatal (wasm32 is `panic = abort`, so it traps): the hook first reports it as a
//! `window/logMessage` error and an `eol/fatal` notification, then the trap surfaces in the worker,
//! which tells the extension to restart it.

use std::cell::RefCell;
use std::rc::Rc;

use eol_core::catalog_cache::{start, Cached, Step, CATALOG_FILE, META_FILE};
use eol_core::host::{Headers, Host, HostError, Response, Timestamp};
use eol_core::net_error::NetError;
use eol_lsp::{
    message_from_json, message_to_json, CatalogLoad, CatalogRequest, Flow, LocalFuture, Output,
    ServerDeps, Spawner, DEFAULT_CATALOG_CHECK_MS, DEFAULT_DEBOUNCE_MS,
};
use js_sys::{Function, Promise, Reflect};
use serde_json::json;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;

use eol_core::walk::{self, DirFs, Kind};

/// Method of the notification sent when the server dies (panic or trap).
pub const FATAL_NOTIFICATION: &str = "eol/fatal";

#[wasm_bindgen(typescript_custom_section)]
const TS_HOST: &'static str = r#"
/** I/O the server needs, supplied by the worker. Sync methods throw an Error whose message is Node's (e.g. `ENOENT: no such file or directory, open '/x'`). */
export interface EolHost {
  /** Throws `EFBIG: file too large, open '<path>'`, without reading, for a file over `max_file_bytes()`. */
  readFile(path: string): string;
  /** Entries of a directory, each a kind letter (`f` file, `d` directory, `l` symlink to a directory) followed by the name. */
  readDir(path: string): string[];
  realPath(path: string): string;
  writeFile(path: string, text: string): void;
  /** `Date.now()`. */
  now(): number;
  /** Local calendar date, `YYYY-MM-DD`. */
  today(): string;
  /** A file of the catalog cache directory (`catalog.json`, `meta.json`); `undefined` when missing or unreadable. */
  readCache(name: string): string | undefined;
  /** Replace a file of the catalog cache directory, creating the directory. Best-effort: may throw. */
  writeCache(name: string, text: string): void;
  /** HTTP GET. Resolves for any status; rejects with a user-facing message when there is no response. */
  fetch(url: string, headers: [string, string][]): Promise<{ status: number; headers: [string, string][]; body: string }>;
  sleep(ms: number): Promise<void>;
}
"#;

#[wasm_bindgen]
extern "C" {
    /// The JS host object (TypeScript: `EolHost`).
    #[wasm_bindgen(typescript_type = "EolHost")]
    pub type JsHost;

    #[wasm_bindgen(method, catch, js_name = readFile)]
    fn read_file(this: &JsHost, path: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readDir)]
    fn read_dir(this: &JsHost, path: &str) -> Result<Vec<String>, JsValue>;
    #[wasm_bindgen(method, catch, js_name = realPath)]
    fn real_path(this: &JsHost, path: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeFile)]
    fn write_file(this: &JsHost, path: &str, text: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &JsHost) -> f64;
    #[wasm_bindgen(method)]
    fn today(this: &JsHost) -> String;
    #[wasm_bindgen(method, catch, js_name = readCache)]
    fn read_cache(this: &JsHost, name: &str) -> Result<Option<String>, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeCache)]
    fn write_cache(this: &JsHost, name: &str, text: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = fetch)]
    fn fetch(this: &JsHost, url: &str, headers: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn sleep(this: &JsHost, ms: f64) -> Result<Promise, JsValue>;
}

/// The text of a JS exception: `Error.message`, a thrown string, or `String(value)`.
fn js_error_text(e: &JsValue) -> String {
    if let Some(err) = e.dyn_ref::<js_sys::Error>() {
        return String::from(err.message());
    }
    if let Some(s) = e.as_string() {
        return s;
    }
    js_sys::JsString::from(e.clone()).into()
}

// ---------------------------------------------------------------- host

struct WasmHost {
    js: Rc<JsHost>,
}

impl Host for WasmHost {
    /// The engine never fetches; catalog loads use the host's async `fetch` (see [`load_catalog`]).
    fn fetch(&self, _url: &str, _headers: &Headers) -> eol_core::host::Result<Response> {
        Err(HostError::Net(NetError {
            message: "fetch unavailable in wasm host".into(),
            ..NetError::default()
        }))
    }

    fn read_file(&self, path: &str) -> eol_core::host::Result<String> {
        self.js.read_file(path).map_err(|e| {
            let text = js_error_text(&e);
            // The JS boundary carries only the error text (see `EolHost.readFile`).
            if text.starts_with("EFBIG") {
                HostError::TooLarge { path: path.into() }
            } else {
                HostError::Io(text)
            }
        })
    }

    fn list_files(&self, globs: &[String]) -> eol_core::host::Result<Vec<String>> {
        Ok(walk::list_files(self, globs))
    }

    fn now(&self) -> Timestamp {
        Timestamp(self.js.now() as i64)
    }
}

impl DirFs for WasmHost {
    fn read_dir(&self, dir: &str) -> Result<Vec<(String, Kind)>, String> {
        let entries = self.js.read_dir(dir).map_err(|e| js_error_text(&e))?;
        Ok(entries
            .into_iter()
            .filter_map(|e| {
                let mut chars = e.chars();
                let kind = match chars.next()? {
                    'f' => Kind::File,
                    'd' => Kind::Dir,
                    'l' => Kind::LinkDir,
                    _ => return None,
                };
                Some((chars.as_str().to_string(), kind))
            })
            .collect())
    }

    fn real_path(&self, path: &str) -> Result<String, String> {
        self.js.real_path(path).map_err(|e| js_error_text(&e))
    }
}

// ---------------------------------------------------------------- catalog

fn get(o: &JsValue, k: &str) -> JsValue {
    Reflect::get(o, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}

/// `[name, value]` pairs as a JS array of two-element arrays.
fn pairs_to_js(pairs: &Headers) -> JsValue {
    pairs
        .iter()
        .map(|(k, v)| js_sys::Array::of2(&JsValue::from_str(k), &JsValue::from_str(v)))
        .collect::<js_sys::Array>()
        .into()
}

fn pairs_from_js(v: &JsValue) -> Headers {
    if !js_sys::Array::is_array(v) {
        return vec![];
    }
    js_sys::Array::from(v)
        .iter()
        .filter_map(|p| {
            let p = js_sys::Array::from(&p);
            Some((p.get(0).as_string()?, p.get(1).as_string()?))
        })
        .collect()
}

/// `{status, headers, body}` from the host's `fetch`; `Err` is its rejection text.
async fn fetch(js: &JsHost, url: &str, headers: &Headers) -> Result<Response, String> {
    let promise = js
        .fetch(url, &pairs_to_js(headers))
        .map_err(|e| js_error_text(&e))?;
    let v = JsFuture::from(promise)
        .await
        .map_err(|e| js_error_text(&e))?;
    Ok(Response {
        status: get(&v, "status").as_f64().unwrap_or(0.0) as u16,
        headers: pairs_from_js(&get(&v, "headers")),
        body: get(&v, "body").as_string().unwrap_or_default(),
    })
}

/// Load the catalog through the host's cache directory (see [`eol_core::catalog_cache`]).
async fn load_catalog(js: Rc<JsHost>, req: CatalogRequest) -> Result<CatalogLoad, String> {
    let read = |name: &str| js.read_cache(name).ok().flatten();
    let cached = Cached::parse(
        read(META_FILE).as_deref(),
        read(CATALOG_FILE).as_deref(),
        &req.api_base_url,
    );
    let now = || Timestamp(js.now() as i64);
    let pending = match start(&req, cached, now()) {
        Step::Done(r) => return r.map_err(|e| e.0),
        Step::Fetch(p) => p,
    };
    let res = fetch(&js, &pending.url, &pending.headers).await;
    let fetched = pending.finish(res, now());
    for (name, text) in &fetched.writes {
        // Best-effort: stop at the first failed write.
        if js.write_cache(name, text).is_err() {
            break;
        }
    }
    fetched.load.map_err(|e| e.0)
}

async fn sleep(js: Rc<JsHost>, ms: u64) {
    if let Ok(p) = js.sleep(ms as f64) {
        let _ = JsFuture::from(p).await;
    }
}

// ---------------------------------------------------------------- panic reporting

thread_local! {
    static PANIC_OUT: RefCell<Option<Function>> = const { RefCell::new(None) };
}

fn notification(method: &str, params: serde_json::Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

/// On panic, report through the host callback *before* the trap: a `window/logMessage` error
/// (visible in the output channel), then `eol/fatal` (the extension restarts the worker).
fn install_panic_hook(out: Function) {
    PANIC_OUT.with(|p| *p.borrow_mut() = Some(out));
    std::panic::set_hook(Box::new(|info| {
        let message = info.to_string();
        let log = notification(
            "window/logMessage",
            json!({ "type": 1, "message": format!("eol-scan: language server panicked: {message}") }),
        );
        let fatal = notification(FATAL_NOTIFICATION, json!({ "message": message }));
        PANIC_OUT.with(|p| {
            if let Ok(p) = p.try_borrow() {
                if let Some(f) = p.as_ref() {
                    let _ = f.call1(&JsValue::NULL, &JsValue::from_str(&log));
                    let _ = f.call1(&JsValue::NULL, &JsValue::from_str(&fatal));
                }
            }
        });
    }));
}

// ---------------------------------------------------------------- server

/// The engine's per-file cap (`MAX_FILE_BYTES`). `readFile` must refuse a larger file, unread,
/// with an `EFBIG…` error so it is never copied into WASM memory.
#[wasm_bindgen]
pub fn max_file_bytes() -> f64 {
    eol_core::engine::MAX_FILE_BYTES as f64
}

/// The language server. Construct with a host object and an `on_message(json: string)` callback.
#[wasm_bindgen]
pub struct Server {
    inner: eol_lsp::Server,
    out: Function,
}

#[wasm_bindgen]
impl Server {
    #[wasm_bindgen(constructor)]
    pub fn new(host: JsHost, on_message: Function) -> Server {
        install_panic_hook(on_message.clone());
        let js = Rc::new(host);
        let cb = on_message.clone();
        let out: Output = Rc::new(move |m| {
            cb.call1(&JsValue::NULL, &JsValue::from_str(&message_to_json(&m)))
                .map(|_| ())
                .map_err(|e| js_error_text(&e))
        });
        let spawn: Spawner = Rc::new(|f: LocalFuture<()>| wasm_bindgen_futures::spawn_local(f));
        let (j1, j2, j3, j4) = (js.clone(), js.clone(), js.clone(), js.clone());
        let deps = ServerDeps {
            load_catalog: Rc::new(move |req| Box::pin(load_catalog(j1.clone(), req))),
            sleep: Rc::new(move |ms| Box::pin(sleep(j2.clone(), ms))),
            today: Rc::new(move || j3.today()),
            write_file: Rc::new(move |p, t| j4.write_file(p, t).map_err(|e| js_error_text(&e))),
            debounce_ms: DEFAULT_DEBOUNCE_MS,
            catalog_check_ms: DEFAULT_CATALOG_CHECK_MS,
        };
        let host: Rc<dyn Host> = Rc::new(WasmHost { js });
        Server {
            inner: eol_lsp::Server::new(host, deps, out, spawn),
            out: on_message,
        }
    }

    /// Handles one JSON-RPC message. Returns `undefined` to keep going, or the exit code (0 after
    /// `shutdown`, else 1) once the client sent `exit`. Unparseable input is logged and ignored.
    pub fn post_message(&self, json: &str) -> Option<u32> {
        let msg = match message_from_json(json) {
            Ok(m) => m,
            Err(e) => {
                let log = notification(
                    "window/logMessage",
                    json!({ "type": 1, "message": format!("eol-scan: ignoring malformed message: {e}") }),
                );
                let _ = self.out.call1(&JsValue::NULL, &JsValue::from_str(&log));
                return None;
            }
        };
        match self.inner.handle(msg) {
            Flow::Continue => None,
            Flow::Exit => Some(if self.inner.shutdown_requested() {
                0
            } else {
                1
            }),
        }
    }

    /// Test hook: panics with `message` (exercises the panic hook and the worker's crash path).
    #[doc(hidden)]
    pub fn debug_panic(&self, message: &str) {
        panic!("{message}");
    }
}
