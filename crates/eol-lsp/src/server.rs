//! Port of `packages/cli/src/lsp/server.ts`: a transport-agnostic LSP server.
//!
//! [`Server::handle`] takes one incoming message at a time (`&self`, interior `RefCell` state) and
//! emits outgoing messages through the [`Output`] callback. Work that waits (catalog loads, timers,
//! client requests) runs as `async` tasks handed to the [`Spawner`]: `wasm_bindgen_futures::spawn_local`
//! under WASM, the small executor in [`crate::native`] natively. No `RefCell` borrow is held across
//! an `.await` or while calling the output callback, and state is re-read after every await (a
//! message may have been handled meanwhile). Scanning is synchronous (the [`Host`] is), so a
//! folder's rescan never interleaves with another one.

use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use eol_core::catalog::Catalog;
use eol_core::config::default_config;
use eol_core::host::Host;
use eol_core::types::RawCatalogFile;
use lsp_server::{Message, Notification, Request, RequestId, Response, ResponseError};
use serde_json::{json, Value};

use crate::code_actions::code_actions_for;
use crate::commands::execute_add_ignore;
use crate::diagnostics::UriMap;
use crate::protocol::{
    commands, message_type, AddIgnoreArgs, CatalogInfo, DisplaySettings, FolderInventory,
    InventoryPayload, SeverityOverride, INVENTORY_CHANGED, INVENTORY_REQUEST,
};
use crate::uri::file_uri_to_path;
use crate::workspace::{
    clear_folder, folder_diagnostics, new_folder, reload_config, scan_folder, watcher_globs,
    FolderState,
};

/// A boxed, non-`Send` future (everything here is single-threaded).
pub type LocalFuture<T> = Pin<Box<dyn Future<Output = T>>>;
/// Sends one outgoing message. An `Err` (closed transport, ...) is logged and otherwise ignored.
pub type Output = Rc<dyn Fn(Message) -> Result<(), String>>;
/// Runs a background task to completion (`spawn_local`).
pub type Spawner = Rc<dyn Fn(LocalFuture<()>)>;

/// TS `debounceMs ?? 300`.
pub const DEFAULT_DEBOUNCE_MS: u64 = 300;
/// TS `catalogCheckMs ?? 3_600_000`.
pub const DEFAULT_CATALOG_CHECK_MS: u64 = 3_600_000;

/// What the server asks the host's catalog loader for (TS `loadCatalog` options; the cache
/// directory, fetch, CA bundle and clock are the host's business).
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogRequest {
    /// From the first workspace folder's config (`cache_ttl_hours`).
    pub ttl_hours: f64,
    /// From the first workspace folder's config (`api_base_url`).
    pub api_base_url: String,
    /// `DisplaySettings.offline`.
    pub offline: bool,
    /// Bypass the TTL (`eol.server.refresh`).
    pub refresh: bool,
}

/// A loaded catalog (TS `CatalogLoad`). Cache, TTL and stale-if-error live in the host.
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogLoad {
    pub raw: RawCatalogFile,
    /// ISO timestamp of the fetch; a change triggers a rebuild and rescan.
    pub fetched_at: String,
    /// Served from an expired cache because the refresh failed.
    pub stale: bool,
    /// A friendly note surfaced as `eol/inventory` `catalog.warning`.
    pub warning: Option<String>,
}

/// Async catalog loader; `Err` is the user-facing reason no catalog is available.
pub type LoadCatalogFn = Rc<dyn Fn(CatalogRequest) -> LocalFuture<Result<CatalogLoad, String>>>;
/// Resolves after the given number of milliseconds.
pub type SleepFn = Rc<dyn Fn(u64) -> LocalFuture<()>>;
/// Today's local calendar date, `YYYY-MM-DD`.
pub type TodayFn = Rc<dyn Fn() -> String>;
/// Writes a whole file (`path`, `text`); `Err` is the error text.
pub type WriteFileFn = Rc<dyn Fn(&str, &str) -> Result<(), String>>;

/// Host services the server needs beyond the synchronous [`Host`].
pub struct ServerDeps {
    /// `Err` is the user-facing reason no catalog is available (TS `CatalogUnavailableError`).
    pub load_catalog: LoadCatalogFn,
    /// Resolves after `ms` milliseconds (debounce and catalog-check timers).
    pub sleep: SleepFn,
    /// Today's *local* calendar date, `YYYY-MM-DD` (TS `todayIso(now())`).
    pub today: TodayFn,
    /// Writes a whole file (`eol.server.addIgnore`). `Err` is the error text.
    pub write_file: WriteFileFn,
    pub debounce_ms: u64,
    pub catalog_check_ms: u64,
}

/// What the transport should do after [`Server::handle`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    Continue,
    /// The client sent `exit`: stop reading and end the process/worker (exit code 0 if
    /// [`Server::shutdown_requested`], else 1, per the LSP spec).
    Exit,
}

#[derive(Default)]
struct Slot {
    value: RefCell<Option<Response>>,
    waker: RefCell<Option<Waker>>,
}

/// The client's response to a server-to-client request.
struct Reply(Rc<Slot>);

impl Future for Reply {
    type Output = Response;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Response> {
        if let Some(r) = self.0.value.borrow_mut().take() {
            return Poll::Ready(r);
        }
        *self.0.waker.borrow_mut() = Some(cx.waker().clone());
        Poll::Pending
    }
}

#[derive(Default)]
struct State {
    folders: Vec<FolderState>,
    display: DisplaySettings,
    catalog: Option<Rc<Catalog>>,
    info: CatalogInfo,
    last_error: Option<String>,
    watch_dynamic: bool,
    /// The `shutdown` request was received (exit code 0 vs 1).
    shutdown: bool,
    /// The `exit` notification was received.
    exited: bool,
    next_id: i32,
    pending: HashMap<RequestId, Rc<Slot>>,
}

impl State {
    /// Timers do no more work after `shutdown` or `exit` (TS `stop()` on both).
    fn stopped(&self) -> bool {
        self.shutdown || self.exited
    }
}

struct Inner {
    host: Rc<dyn Host>,
    deps: ServerDeps,
    out: Output,
    spawn: Spawner,
    st: RefCell<State>,
}

/// The eol-scan language server. Cheap to clone (shared state).
#[derive(Clone)]
pub struct Server {
    inner: Rc<Inner>,
}

fn internal_error(method: &str, message: &str) -> ResponseError {
    // vscode-jsonrpc's reply for a handler that threw a plain Error.
    ResponseError {
        code: -32603,
        message: format!("Request {method} failed with message: {message}"),
        data: None,
    }
}

fn invalid_params(message: &str) -> ResponseError {
    ResponseError {
        code: -32602,
        message: message.into(),
        data: None,
    }
}

impl Server {
    pub fn new(host: Rc<dyn Host>, deps: ServerDeps, out: Output, spawn: Spawner) -> Server {
        Server {
            inner: Rc::new(Inner {
                host,
                deps,
                out,
                spawn,
                st: RefCell::new(State::default()),
            }),
        }
    }

    /// Whether the `shutdown` request was received (an `exit` alone does not count).
    pub fn shutdown_requested(&self) -> bool {
        self.inner.st.borrow().shutdown
    }

    /// Handle one incoming message.
    pub fn handle(&self, msg: Message) -> Flow {
        let i = &self.inner;
        match msg {
            Message::Request(r) => i.on_request(r),
            Message::Notification(n) => {
                if n.method == "exit" {
                    i.st.borrow_mut().exited = true;
                    return Flow::Exit;
                }
                i.on_notification(n);
            }
            Message::Response(r) => {
                let slot = i.st.borrow_mut().pending.remove(&r.id);
                if let Some(slot) = slot {
                    *slot.value.borrow_mut() = Some(r);
                    let w = slot.waker.borrow_mut().take();
                    if let Some(w) = w {
                        w.wake();
                    }
                }
            }
        }
        Flow::Continue
    }
}

impl Inner {
    fn spawn(self: &Rc<Self>, f: impl Future<Output = ()> + 'static) {
        (self.spawn)(Box::pin(f));
    }

    fn send(&self, m: Message) -> Result<(), String> {
        (self.out)(m)
    }

    /// `connection.console.error/warn` (window/logMessage).
    fn log(&self, typ: u8, message: &str) {
        let _ = self.send(Message::Notification(Notification::new(
            "window/logMessage".into(),
            json!({ "type": typ, "message": message }),
        )));
    }

    /// Notifications are fire-and-forget; a failed write is logged, never propagated.
    fn notify(&self, method: &str, params: Value) {
        if let Err(e) = self.send(Message::Notification(Notification::new(
            method.into(),
            params,
        ))) {
            self.log(
                message_type::ERROR,
                &format!("eol-scan: notification {method} failed: {e}"),
            );
        }
    }

    /// Publish every entry; one failed send does not stop the others.
    fn publish(&self, map: UriMap) {
        for (uri, diagnostics) in map {
            let n = Notification::new(
                "textDocument/publishDiagnostics".into(),
                json!({ "uri": uri, "diagnostics": diagnostics }),
            );
            if let Err(e) = self.send(Message::Notification(n)) {
                self.log(
                    message_type::ERROR,
                    &format!("eol-scan: publishing diagnostics for {uri} failed: {e}"),
                );
            }
        }
    }

    fn respond(&self, id: RequestId, r: Result<Value, ResponseError>) {
        let resp = match r {
            Ok(v) => Response::new_ok(id, v),
            Err(e) => Response {
                id,
                result: None,
                error: Some(e),
            },
        };
        let _ = self.send(Message::Response(resp));
    }

    /// Send a server-to-client request; resolves with the client's response.
    fn request(&self, method: &str, params: Value) -> Reply {
        let slot = Rc::new(Slot::default());
        let id = {
            let mut st = self.st.borrow_mut();
            st.next_id += 1;
            let id = RequestId::from(format!("eol-scan/{}", st.next_id));
            st.pending.insert(id.clone(), slot.clone());
            id
        };
        if let Err(e) = self.send(Message::Request(Request::new(
            id.clone(),
            method.into(),
            params,
        ))) {
            self.st.borrow_mut().pending.remove(&id);
            *slot.value.borrow_mut() = Some(Response {
                id,
                result: None,
                error: Some(ResponseError {
                    code: -32603,
                    message: e,
                    data: None,
                }),
            });
        }
        Reply(slot)
    }

    fn folder_uris(&self) -> Vec<String> {
        self.st
            .borrow()
            .folders
            .iter()
            .map(|f| f.uri.clone())
            .collect()
    }

    fn add_folder(st: &mut State, uri: &str, name: &str) {
        if !st.folders.iter().any(|f| f.uri == uri) {
            st.folders.push(new_folder(uri, name));
        }
    }

    // ---- catalog ----

    /// Returns true when the catalog changed in a way that needs a rescan.
    async fn load_cat(self: &Rc<Self>, refresh: bool) -> bool {
        let req = {
            let st = self.st.borrow();
            let first = st
                .folders
                .first()
                .map(|f| f.config.clone())
                .unwrap_or_else(default_config);
            CatalogRequest {
                ttl_hours: first.cache_ttl_hours,
                api_base_url: first.api_base_url,
                offline: st.display.offline == Some(true),
                refresh,
            }
        };
        let loaded = (self.deps.load_catalog)(req).await;
        match loaded {
            Ok(l) => {
                let mut st = self.st.borrow_mut();
                // Re-read after the await: another load may have finished meanwhile.
                let changed =
                    st.catalog.is_none() || st.info.fetched_at.as_ref() != Some(&l.fetched_at);
                if changed {
                    st.catalog = Some(Rc::new(Catalog::build(l.raw)));
                }
                st.info = CatalogInfo {
                    fetched_at: Some(l.fetched_at),
                    stale: l.stale,
                    error: None,
                    warning: l.warning,
                };
                st.last_error = None;
                changed
            }
            Err(message) => {
                let show = {
                    let mut st = self.st.borrow_mut();
                    let show = if st.catalog.is_none() {
                        st.info = CatalogInfo {
                            stale: false,
                            error: Some(message.clone()),
                            ..CatalogInfo::default()
                        };
                        st.last_error.as_ref() != Some(&message)
                    } else {
                        // Keep serving the catalog we have; record why the refresh failed.
                        st.info.warning = Some(message.clone());
                        false
                    };
                    st.last_error = Some(message.clone());
                    show
                };
                if show {
                    self.notify(
                        "window/showMessage",
                        json!({ "type": message_type::ERROR, "message": format!("eol-scan: {message}") }),
                    );
                }
                false
            }
        }
    }

    async fn check_catalog(self: &Rc<Self>) {
        {
            let st = self.st.borrow();
            if st.catalog.is_none() && st.folders.is_empty() {
                return;
            }
        }
        if self.load_cat(false).await {
            self.refresh(&self.folder_uris());
        }
    }

    // ---- scanning ----

    /// Reload config, scan (when a catalog is loaded) and publish one folder.
    fn rescan(&self, uri: &str) {
        let map = {
            let mut guard = self.st.borrow_mut();
            let st = &mut *guard;
            let catalog = st.catalog.clone();
            let over: Option<SeverityOverride> = st.display.severity;
            let Some(f) = st.folders.iter_mut().find(|f| f.uri == uri) else {
                return;
            };
            reload_config(f, &*self.host);
            match &catalog {
                Some(c) => scan_folder(f, &*self.host, c, &(self.deps.today)()),
                None => {
                    f.items = vec![];
                    f.errors = vec![];
                }
            }
            folder_diagnostics(f, over.as_ref())
        };
        self.publish(map);
    }

    fn refresh(&self, uris: &[String]) {
        for u in uris {
            self.rescan(u);
        }
        self.notify(INVENTORY_CHANGED, Value::Null);
    }

    fn schedule(self: &Rc<Self>, uri: &str) {
        let gen = {
            let mut st = self.st.borrow_mut();
            let Some(f) = st.folders.iter_mut().find(|f| f.uri == uri) else {
                return;
            };
            f.debounce_gen += 1;
            f.debounce_gen
        };
        let me = self.clone();
        let uri = uri.to_string();
        self.spawn(async move {
            (me.deps.sleep)(me.deps.debounce_ms).await;
            let current = {
                let st = me.st.borrow();
                !st.stopped()
                    && st
                        .folders
                        .iter()
                        .any(|f| f.uri == uri && f.debounce_gen == gen)
            };
            if current {
                me.refresh(&[uri]);
            }
        });
    }

    fn publish_all(&self) {
        let maps: Vec<UriMap> = {
            let mut guard = self.st.borrow_mut();
            let st = &mut *guard;
            let over = st.display.severity;
            st.folders
                .iter_mut()
                .map(|f| folder_diagnostics(f, over.as_ref()))
                .collect()
        };
        for m in maps {
            self.publish(m);
        }
    }

    // ---- lifecycle ----

    fn initialize(&self, params: &Value) -> Value {
        let mut st = self.st.borrow_mut();
        st.display =
            DisplaySettings::from_json(params.get("initializationOptions").unwrap_or(&Value::Null));
        st.watch_dynamic = params
            .pointer("/capabilities/workspace/didChangeWatchedFiles/dynamicRegistration")
            == Some(&Value::Bool(true));
        let folders = params
            .get("workspaceFolders")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty());
        if let Some(folders) = folders {
            for f in folders {
                if let (Some(u), Some(n)) = (f["uri"].as_str(), f["name"].as_str()) {
                    Self::add_folder(&mut st, u, n);
                }
            }
        } else if let Some(root) = params.get("rootUri").and_then(Value::as_str) {
            let name = root.rsplit('/').next().unwrap_or("root");
            Self::add_folder(&mut st, root, name);
        }
        json!({ "capabilities": {
            "textDocumentSync": 0,
            "codeActionProvider": true,
            "executeCommandProvider": { "commands": commands::ALL },
            "workspace": { "workspaceFolders": { "supported": true, "changeNotifications": true } },
        } })
    }

    async fn initialized(self: Rc<Self>) {
        let watch = self.st.borrow().watch_dynamic;
        if watch {
            let watchers: Vec<Value> = watcher_globs()
                .into_iter()
                .map(|g| json!({ "globPattern": g }))
                .collect();
            let resp = self
                .request(
                    "client/registerCapability",
                    json!({ "registrations": [{
                        "id": "eol-scan/watched-files",
                        "method": "workspace/didChangeWatchedFiles",
                        "registerOptions": { "watchers": watchers },
                    }] }),
                )
                .await;
            if let Some(e) = resp.error {
                self.log(
                    message_type::WARNING,
                    &format!("Could not register file watchers: {}", e.message),
                );
            }
        }
        {
            let mut st = self.st.borrow_mut();
            for f in st.folders.iter_mut() {
                reload_config(f, &*self.host);
            }
        }
        self.load_cat(false).await;
        self.refresh(&self.folder_uris());
        loop {
            (self.deps.sleep)(self.deps.catalog_check_ms).await;
            if self.st.borrow().stopped() {
                break;
            }
            self.check_catalog().await;
        }
    }

    // ---- handlers ----

    fn on_request(self: &Rc<Self>, r: Request) {
        let Request { id, method, params } = r;
        let result = match method.as_str() {
            "initialize" => Ok(self.initialize(&params)),
            "shutdown" => {
                self.st.borrow_mut().shutdown = true;
                Ok(Value::Null)
            }
            INVENTORY_REQUEST => Ok(self.inventory()),
            "textDocument/codeAction" => Ok(self.code_actions(&params)),
            "workspace/executeCommand" => {
                let me = self.clone();
                self.spawn(async move {
                    let r = me.execute_command(&params).await;
                    me.respond(id, r);
                });
                return;
            }
            _ => Err(ResponseError {
                code: -32601,
                message: format!("Unhandled method {method}"),
                data: None,
            }),
        };
        self.respond(id, result);
    }

    fn inventory(&self) -> Value {
        let st = self.st.borrow();
        let payload = InventoryPayload {
            folders: st
                .folders
                .iter()
                .map(|f| FolderInventory {
                    uri: f.uri.clone(),
                    name: f.name.clone(),
                    config_path: f.config_path.clone(),
                    items: f.items.clone(),
                    errors: f.errors.clone(),
                })
                .collect(),
            catalog: st.info.clone(),
        };
        serde_json::to_value(payload).expect("inventory serialises")
    }

    fn code_actions(&self, params: &Value) -> Value {
        let diagnostics = params
            .pointer("/context/diagnostics")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if diagnostics.is_empty() {
            return json!([]);
        }
        let uri = params
            .pointer("/textDocument/uri")
            .and_then(Value::as_str)
            .unwrap_or("");
        // Indentation falls back to none when the file cannot be read.
        let text = self
            .host
            .read_file(&file_uri_to_path(uri))
            .unwrap_or_default();
        Value::Array(code_actions_for(&diagnostics, uri, &text))
    }

    async fn execute_command(self: &Rc<Self>, params: &Value) -> Result<Value, ResponseError> {
        let command = params.get("command").and_then(Value::as_str).unwrap_or("");
        let arg0 = params.pointer("/arguments/0");
        match command {
            commands::REFRESH => {
                self.load_cat(true).await;
                self.refresh(&self.folder_uris());
                Ok(Value::Null)
            }
            commands::RESCAN => {
                self.refresh(&self.folder_uris());
                Ok(Value::Null)
            }
            commands::ADD_IGNORE => {
                let a = arg0.filter(|a| a.is_object());
                let s = |k: &str| {
                    a.and_then(|a| a.get(k))
                        .and_then(Value::as_str)
                        .map(String::from)
                };
                let folder_uri = s("folderUri").filter(|u| !u.is_empty()).ok_or_else(|| {
                    invalid_params("eol.server.addIgnore requires a folderUri argument")
                })?;
                let args = AddIgnoreArgs {
                    folder_uri,
                    product: s("product"),
                    cycle: s("cycle"),
                    file: s("file"),
                    until: s("until"),
                    reason: s("reason"),
                };
                let path = execute_add_ignore(&args, &*self.host, &*self.deps.write_file)
                    .map_err(|e| internal_error("workspace/executeCommand", &e))?;
                let target = {
                    let st = self.st.borrow();
                    let want = trim_trailing_slashes_uri(&args.folder_uri);
                    st.folders
                        .iter()
                        .find(|f| f.uri == args.folder_uri)
                        .or_else(|| {
                            st.folders
                                .iter()
                                .find(|f| trim_trailing_slashes_uri(&f.uri) == want)
                        })
                        .map(|f| f.uri.clone())
                };
                if let Some(u) = target {
                    self.refresh(&[u]);
                }
                Ok(json!(path))
            }
            commands::OPEN_URL => {
                let url = arg0
                    .and_then(Value::as_str)
                    .ok_or_else(|| invalid_params("eol.server.openUrl requires a URL argument"))?;
                let resp = self
                    .request(
                        "window/showDocument",
                        json!({ "uri": url, "external": true }),
                    )
                    .await;
                match resp.error {
                    Some(e) => Err(e),
                    None => Ok(Value::Null),
                }
            }
            other => Err(ResponseError {
                code: -32601,
                message: format!("Unknown command: {other}"),
                data: None,
            }),
        }
    }

    fn on_notification(self: &Rc<Self>, n: Notification) {
        let p = &n.params;
        match n.method.as_str() {
            "initialized" => {
                let me = self.clone();
                self.spawn(me.initialized());
            }
            "workspace/didChangeWatchedFiles" => {
                let changes = p
                    .get("changes")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                // One debounce timer per affected folder, however many changes the batch holds.
                let folders = self.folder_uris();
                let prefixes: Vec<String> = folders
                    .iter()
                    .map(|f| format!("{}/", f.trim_end_matches('/')))
                    .collect();
                let mut hit = vec![false; folders.len()];
                for c in changes {
                    let Some(u) = c.get("uri").and_then(Value::as_str) else {
                        continue;
                    };
                    for (i, p) in prefixes.iter().enumerate() {
                        hit[i] |= u.starts_with(p.as_str());
                    }
                }
                for (f, _) in folders.iter().zip(hit).filter(|(_, h)| *h) {
                    self.schedule(f);
                }
            }
            "workspace/didChangeConfiguration" => {
                let Some(eol) = p.pointer("/settings/eol").filter(|s| s.is_object()) else {
                    return;
                };
                {
                    let mut st = self.st.borrow_mut();
                    let new = DisplaySettings::from_json(eol);
                    if eol.get("offline").is_some() {
                        st.display.offline = new.offline;
                    }
                    match (eol.get("severity"), new.severity) {
                        (Some(_), Some(s)) => {
                            let mut merged = st.display.severity.unwrap_or_default();
                            merged.red = s.red.or(merged.red);
                            merged.yellow = s.yellow.or(merged.yellow);
                            merged.orange = s.orange.or(merged.orange);
                            st.display.severity = Some(merged);
                        }
                        (Some(_), None) => st.display.severity = None,
                        (None, _) => {}
                    }
                }
                self.publish_all();
            }
            "workspace/didChangeWorkspaceFolders" => {
                let list = |k: &str| -> Vec<(String, String)> {
                    p.pointer(&format!("/event/{k}"))
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|f| {
                            Some((
                                f["uri"].as_str()?.to_string(),
                                f["name"].as_str().unwrap_or("").to_string(),
                            ))
                        })
                        .collect()
                };
                for (u, _) in list("removed") {
                    let cleared = {
                        let mut st = self.st.borrow_mut();
                        st.folders.iter().position(|f| f.uri == u).map(|i| {
                            let mut f = st.folders.remove(i);
                            f.debounce_gen += 1;
                            clear_folder(&mut f)
                        })
                    };
                    if let Some(map) = cleared {
                        self.publish(map);
                    }
                }
                let added: Vec<String> = {
                    let mut st = self.st.borrow_mut();
                    list("added")
                        .into_iter()
                        .map(|(u, name)| {
                            Self::add_folder(&mut st, &u, &name);
                            u
                        })
                        .collect()
                };
                self.refresh(&added);
            }
            _ => {}
        }
    }
}

/// Folder URIs compare without trailing slashes.
fn trim_trailing_slashes_uri(u: &str) -> &str {
    u.trim_end_matches('/')
}
