//! Test harness for the eol-lsp integration tests: a port of `packages/cli/test/lsp/client.ts`
//! over `lsp_server::Connection::memory()`, with an in-memory file system, the fixture catalog and a
//! manually advanced clock for the server's timers.
#![allow(dead_code)]

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use eol_core::engine::{IgnoredBy, InventoryItem, Matched, ScanResult};
use eol_core::host::{Headers, Host, HostError, MemoryHost, Response, Timestamp};
use eol_core::types::{Ecosystem, Position, Range, RawCatalogFile, Source, Tier};
use eol_lsp::{CatalogLoad, CatalogRequest, ServerDeps};
use lsp_server::{Connection, Message, Notification, Request, RequestId, ResponseError};
use serde_json::{json, Value};

pub const FETCHED_AT: &str = "2026-10-19T00:00:00.000Z";

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

pub fn fixture_catalog() -> RawCatalogFile {
    let text = std::fs::read_to_string(repo_root().join("fixtures/catalog.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

/// `okCatalog` from `client.ts`.
pub fn ok_catalog(_: &CatalogRequest) -> Result<CatalogLoad, String> {
    Ok(CatalogLoad {
        raw: fixture_catalog(),
        fetched_at: FETCHED_AT.into(),
        stale: false,
        warning: None,
    })
}

/// `pathToFileURL(path).href` for the plain ASCII paths the tests use.
pub fn uri(path: &str) -> String {
    format!("file://{path}")
}

/// A shared in-memory file system: the server's [`Host`] and the test (which edits files like
/// `writeFileSync` does) both see it. Reading a directory fails with `EISDIR`, as Node does.
#[derive(Clone, Default)]
pub struct Fs {
    mem: Arc<Mutex<MemoryHost>>,
    paths: Arc<Mutex<BTreeSet<String>>>,
}

impl Fs {
    pub fn new() -> Fs {
        Fs::default()
    }

    pub fn write(&self, path: &str, text: &str) {
        self.mem.lock().unwrap().add_file(path, text);
        self.paths.lock().unwrap().insert(path.to_string());
    }

    pub fn unreadable(&self, path: &str) {
        self.mem.lock().unwrap().add_unreadable(path);
        self.paths.lock().unwrap().insert(path.to_string());
    }

    pub fn read(&self, path: &str) -> Option<String> {
        self.mem.lock().unwrap().read_file(path).ok()
    }

    /// Copy `fixtures/repos/{name}` to `at` (the `tmpCopy` of the TS tests).
    pub fn mount(&self, name: &str, at: &str) -> String {
        fn walk(fs: &Fs, dir: &Path, at: &str) {
            for e in std::fs::read_dir(dir).unwrap() {
                let e = e.unwrap();
                let name = e.file_name().to_string_lossy().into_owned();
                let target = format!("{at}/{name}");
                if e.file_type().unwrap().is_dir() {
                    walk(fs, &e.path(), &target);
                } else {
                    fs.write(&target, &std::fs::read_to_string(e.path()).unwrap());
                }
            }
        }
        walk(self, &repo_root().join("fixtures/repos").join(name), at);
        at.to_string()
    }

    fn is_dir(&self, path: &str) -> bool {
        let prefix = format!("{}/", path.trim_end_matches('/'));
        self.paths
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.starts_with(&prefix))
    }
}

impl Host for Fs {
    fn fetch(&self, url: &str, headers: &Headers) -> eol_core::host::Result<Response> {
        self.mem.lock().unwrap().fetch(url, headers)
    }

    fn read_file(&self, path: &str) -> eol_core::host::Result<String> {
        let r = self.mem.lock().unwrap().read_file(path);
        match r {
            Err(_) if self.is_dir(path) => Err(HostError::Io(
                "EISDIR: illegal operation on a directory, read".into(),
            )),
            r => r,
        }
    }

    fn list_files(&self, globs: &[String]) -> eol_core::host::Result<Vec<String>> {
        self.mem.lock().unwrap().list_files(globs)
    }

    fn now(&self) -> Timestamp {
        self.mem.lock().unwrap().now
    }
}

struct SleepSlot {
    fired: AtomicBool,
    waker: Mutex<Option<Waker>>,
}

#[derive(Default)]
struct ClockInner {
    now: u64,
    timers: Vec<(u64, Arc<SleepSlot>)>,
}

/// A fake clock behind `ServerDeps::sleep`: timers fire only when the test calls [`FakeClock::advance`].
#[derive(Default)]
pub struct FakeClock {
    inner: Mutex<ClockInner>,
}

impl FakeClock {
    pub fn sleep(self: &Arc<Self>, ms: u64) -> impl Future<Output = ()> {
        FakeSleep {
            clock: self.clone(),
            ms,
            slot: None,
        }
    }

    /// Move time forward and fire every timer that is now due.
    pub fn advance(&self, ms: u64) {
        let due: Vec<Arc<SleepSlot>> = {
            let mut inner = self.inner.lock().unwrap();
            inner.now += ms;
            let now = inner.now;
            let (due, keep) = std::mem::take(&mut inner.timers)
                .into_iter()
                .partition(|(d, _)| *d <= now);
            inner.timers = keep;
            due.into_iter().map(|(_, s)| s).collect()
        };
        for s in due {
            s.fired.store(true, Ordering::SeqCst);
            if let Some(w) = s.waker.lock().unwrap().take() {
                w.wake();
            }
        }
    }

    /// Timers registered and not yet fired.
    pub fn pending(&self) -> usize {
        self.inner.lock().unwrap().timers.len()
    }
}

struct FakeSleep {
    clock: Arc<FakeClock>,
    ms: u64,
    slot: Option<Arc<SleepSlot>>,
}

impl Future for FakeSleep {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let slot = match &self.slot {
            Some(s) => s.clone(),
            None => {
                let s = Arc::new(SleepSlot {
                    fired: AtomicBool::new(false),
                    waker: Mutex::new(None),
                });
                let mut inner = self.clock.inner.lock().unwrap();
                let deadline = inner.now + self.ms;
                inner.timers.push((deadline, s.clone()));
                drop(inner);
                self.slot = Some(s.clone());
                s
            }
        };
        *slot.waker.lock().unwrap() = Some(cx.waker().clone());
        if slot.fired.load(Ordering::SeqCst) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    }
}

pub type LoadFn = Arc<dyn Fn(&CatalogRequest) -> Result<CatalogLoad, String> + Send + Sync>;

pub struct Opts {
    pub root_uri: Option<String>,
    pub folders: Vec<(String, String)>,
    pub init_options: Value,
    pub load_catalog: Option<LoadFn>,
    pub catalog_check_ms: Option<u64>,
    /// Make the server's first publishDiagnostics fail with this message (`failSendOnce`).
    pub fail_publish_once: Option<String>,
    pub dynamic_registration: bool,
    /// Use `eol_lsp::sleep` (real time) instead of the fake clock.
    pub real_sleep: bool,
    pub fs: Fs,
}

impl Default for Opts {
    fn default() -> Opts {
        Opts {
            root_uri: None,
            folders: vec![],
            init_options: Value::Null,
            load_catalog: None,
            catalog_check_ms: None,
            fail_publish_once: None,
            dynamic_registration: true,
            real_sleep: false,
            fs: Fs::new(),
        }
    }
}

pub const TIMEOUT: Duration = Duration::from_secs(5);

pub struct TestClient {
    conn: Option<Connection>,
    thread: Option<JoinHandle<()>>,
    pub clock: Arc<FakeClock>,
    pub fs: Fs,
    pub loads: Arc<Mutex<Vec<CatalogRequest>>>,
    queue: RefCell<VecDeque<Message>>,
    next_id: Cell<i32>,
    pub initialize_result: Value,
}

pub fn start(opts: Opts) -> TestClient {
    let (server, client) = Connection::memory();
    let clock = Arc::new(FakeClock::default());
    let loads = Arc::new(Mutex::new(Vec::new()));
    let fs = opts.fs.clone();
    let thread = {
        let clock = clock.clone();
        let loads = loads.clone();
        let fs = fs.clone();
        let load: LoadFn = opts.load_catalog.clone().unwrap_or(Arc::new(ok_catalog));
        let check = opts.catalog_check_ms;
        let fail = opts.fail_publish_once.clone();
        let real = opts.real_sleep;
        std::thread::spawn(move || {
            let host: Rc<dyn Host> = Rc::new(fs.clone());
            let deps = ServerDeps {
                load_catalog: Rc::new(move |req: CatalogRequest| {
                    loads.lock().unwrap().push(req.clone());
                    let r = load(&req);
                    Box::pin(async move { r })
                }),
                sleep: if real {
                    Rc::new(|ms| Box::pin(eol_lsp::sleep(ms)))
                } else {
                    Rc::new(move |ms| Box::pin(clock.sleep(ms)))
                },
                today: Rc::new(|| "2026-10-19".to_string()),
                write_file: Rc::new(move |p: &str, t: &str| {
                    fs.write(p, t);
                    Ok(())
                }),
                debounce_ms: 20,
                catalog_check_ms: check.unwrap_or(eol_lsp::DEFAULT_CATALOG_CHECK_MS),
            };
            let sender = server.sender;
            let failed = Cell::new(false);
            eol_lsp::run_server_with_output(server.receiver, host, deps, move |m| {
                if let (Some(msg), Message::Notification(n)) = (&fail, &m) {
                    if n.method == "textDocument/publishDiagnostics" && !failed.get() {
                        failed.set(true);
                        return Err(msg.clone());
                    }
                }
                sender.send(m).map_err(|e| e.to_string())
            })
            .unwrap();
        })
    };
    let mut c = TestClient {
        conn: Some(client),
        thread: Some(thread),
        clock,
        fs,
        loads,
        queue: RefCell::new(VecDeque::new()),
        next_id: Cell::new(1),
        initialize_result: Value::Null,
    };
    let folders: Vec<Value> = if !opts.folders.is_empty() {
        opts.folders
            .iter()
            .map(|(u, n)| json!({ "uri": u, "name": n }))
            .collect()
    } else if let Some(r) = &opts.root_uri {
        vec![json!({ "uri": r, "name": "root" })]
    } else {
        vec![]
    };
    let root = folders
        .first()
        .map(|f| f["uri"].clone())
        .unwrap_or(Value::Null);
    let mut init = json!({
        "processId": null,
        "rootUri": root,
        "workspaceFolders": folders,
        "capabilities": { "workspace": {
            "workspaceFolders": true,
            "didChangeWatchedFiles": { "dynamicRegistration": opts.dynamic_registration },
            "didChangeConfiguration": { "dynamicRegistration": true },
        } },
    });
    if !opts.init_options.is_null() {
        init["initializationOptions"] = opts.init_options.clone();
    }
    c.initialize_result = c.request("initialize", init).expect("initialize");
    c.notify("initialized", json!({}));
    c
}

impl TestClient {
    fn conn(&self) -> &Connection {
        self.conn.as_ref().unwrap()
    }

    /// One message from the server (auto-answering its requests, which are still queued).
    fn recv(&self, timeout: Duration) -> Option<Message> {
        let m = self.conn().receiver.recv_timeout(timeout).ok()?;
        self.answer(&m);
        Some(m)
    }

    fn answer(&self, m: &Message) {
        if let Message::Request(r) = m {
            let result = match r.method.as_str() {
                "window/showDocument" => json!({ "success": true }),
                "workspace/configuration" => json!([]),
                _ => Value::Null,
            };
            let _ = self
                .conn()
                .sender
                .send(Message::Response(lsp_server::Response::new_ok(
                    r.id.clone(),
                    result,
                )));
        }
    }

    /// The next unconsumed message matching `pred`; others stay queued.
    pub fn take(
        &self,
        label: &str,
        timeout: Duration,
        pred: impl Fn(&Message) -> bool,
    ) -> Result<Message, String> {
        {
            let mut q = self.queue.borrow_mut();
            if let Some(i) = q.iter().position(&pred) {
                return Ok(q.remove(i).unwrap());
            }
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.recv(left) {
                Some(m) if pred(&m) => return Ok(m),
                Some(m) => self.queue.borrow_mut().push_back(m),
                None => {
                    return Err(format!(
                        "timed out after {}ms waiting for {label}",
                        timeout.as_millis()
                    ))
                }
            }
        }
    }

    pub fn next_notification_within(&self, method: &str, ms: u64) -> Result<Value, String> {
        self.take(
            &format!("notification {method}"),
            Duration::from_millis(ms),
            |m| matches!(m, Message::Notification(n) if n.method == method),
        )
        .map(|m| match m {
            Message::Notification(n) => n.params,
            _ => unreachable!(),
        })
    }

    pub fn next_notification(&self, method: &str) -> Value {
        self.next_notification_within(method, TIMEOUT.as_millis() as u64)
            .unwrap()
    }

    pub fn next_diagnostics_within(&self, uri: &str, ms: u64) -> Result<Vec<Value>, String> {
        self.take(
            &format!("diagnostics for {uri}"),
            Duration::from_millis(ms),
            |m| {
                matches!(m, Message::Notification(n)
                    if n.method == "textDocument/publishDiagnostics" && n.params["uri"] == uri)
            },
        )
        .map(|m| match m {
            Message::Notification(n) => n.params["diagnostics"].as_array().unwrap().clone(),
            _ => unreachable!(),
        })
    }

    pub fn next_diagnostics(&self, uri: &str) -> Vec<Value> {
        self.next_diagnostics_within(uri, TIMEOUT.as_millis() as u64)
            .unwrap()
    }

    /// Params of the next server request with this method (already answered).
    pub fn next_server_request(&self, method: &str) -> Value {
        match self
            .take(
                &format!("request {method}"),
                TIMEOUT,
                |m| matches!(m, Message::Request(r) if r.method == method),
            )
            .unwrap()
        {
            Message::Request(r) => r.params,
            _ => unreachable!(),
        }
    }

    pub fn next_show_document(&self) -> Value {
        self.next_server_request("window/showDocument")
    }

    /// Number of already-received, unconsumed notifications with this method.
    pub fn pending_notifications(&self, method: &str) -> usize {
        while let Ok(m) = self.conn().receiver.try_recv() {
            self.answer(&m);
            self.queue.borrow_mut().push_back(m);
        }
        self.queue
            .borrow()
            .iter()
            .filter(|m| matches!(m, Message::Notification(n) if n.method == method))
            .count()
    }

    pub fn request(&self, method: &str, params: Value) -> Result<Value, ResponseError> {
        let id = self.next_id.get();
        self.next_id.set(id + 1);
        let rid = RequestId::from(id);
        self.conn()
            .sender
            .send(Message::Request(Request::new(
                rid.clone(),
                method.into(),
                params,
            )))
            .unwrap();
        let m = self
            .take(
                &format!("response to {method}"),
                TIMEOUT,
                |m| matches!(m, Message::Response(r) if r.id == rid),
            )
            .unwrap();
        match m {
            Message::Response(r) => match r.error {
                Some(e) => Err(e),
                None => Ok(r.result.unwrap_or(Value::Null)),
            },
            _ => unreachable!(),
        }
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.conn()
            .sender
            .send(Message::Notification(Notification::new(
                method.into(),
                params,
            )))
            .unwrap();
    }

    pub fn inventory(&self) -> Value {
        self.request("eol/inventory", Value::Null).unwrap()
    }

    pub fn execute(&self, command: &str, args: Value) -> Result<Value, ResponseError> {
        let mut p = json!({ "command": command });
        if !args.is_null() {
            p["arguments"] = args;
        }
        self.request("workspace/executeCommand", p)
    }

    /// Ask the server to exit and wait for its loop to end.
    pub fn exit(mut self) {
        self.notify("exit", Value::Null);
        self.thread.take().unwrap().join().unwrap();
    }

    /// Whether the server thread has ended.
    pub fn server_finished(&self) -> bool {
        self.thread.as_ref().is_none_or(|t| t.is_finished())
    }
}

impl Drop for TestClient {
    fn drop(&mut self) {
        // Disconnecting the client ends the server loop.
        drop(self.conn.take());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub fn has_red_nvmrc(inv: &Value) -> bool {
    inv["folders"][0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["file"] == ".nvmrc" && i["tier"] == "red")
}

const fn pos(line: u32) -> Range {
    Range {
        start: Position { line, character: 0 },
        end: Position { line, character: 2 },
    }
}

fn item(
    file: &str,
    line: u32,
    tier: Tier,
    product: Option<&str>,
    cycle: Option<&str>,
    message: &str,
) -> InventoryItem {
    InventoryItem {
        id: format!("{file}:{line}"),
        detector: "test".into(),
        ecosystem: Ecosystem::Runtime,
        name: "x".into(),
        raw_version: "1".into(),
        version: None,
        source: Source::Versionfile,
        context: "test".into(),
        file: file.into(),
        range: pos(line),
        anchor_file: file.into(),
        anchor_range: pos(line),
        product: product.map(String::from),
        product_label: None,
        message: message.into(),
        link: None,
        matched: matched(tier, cycle),
        ignored_by: None,
    }
}

/// A matched release for any tier but `Unknown`.
pub fn matched(tier: Tier, cycle: Option<&str>) -> Option<Matched> {
    (tier != Tier::Unknown).then(|| Matched {
        tier,
        cycle: cycle.unwrap_or("1").into(),
        release_date: "2020-01-01".into(),
        latest_patch: None,
        kind: None,
        date: None,
        days_until: None,
        latest: None,
    })
}

/// `sampleResult` from `packages/cli/test/helpers.ts`.
pub fn sample_result() -> ScanResult {
    let mut legacy = item(
        "legacy/.nvmrc",
        0,
        Tier::Red,
        Some("nodejs"),
        Some("12"),
        "nodejs 12 reached end of life on 2022-04-30 (legacy/.nvmrc).",
    );
    legacy.ignored_by = Some(IgnoredBy::Config {
        index: 0,
        line: 0,
        has_reason: false,
    });
    let mut tools = item(
        "tools.txt",
        0,
        Tier::Unknown,
        None,
        None,
        "frobnicate is not tracked by endoflife.date (tools.txt).",
    );
    tools.name = "frobnicate".into();
    tools.raw_version = "9".into();
    ScanResult {
        items: vec![
            item(".nvmrc", 0, Tier::Red, Some("nodejs"), Some("16"), "nodejs 16 reached end of life on 2023-09-11 (.nvmrc)."),
            item(".python-version", 0, Tier::Orange, Some("python"), Some("3.13"), "python 3.13 active support ended on 2027-10-01; security fixes only until 2029-10-31 (.python-version)."),
            item("docker-compose.yml", 2, Tier::Yellow, Some("postgresql"), Some("14"), "postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker image)."),
            legacy,
            tools,
        ],
        errors: vec![],
    }
}
