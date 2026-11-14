//! THROWAWAY SPIKE (Task 2) - deleted in Task 14.
//!
//! Question: can a sync, lsp-server-style message loop compiled to wasm32-unknown-unknown call an
//! async JS `host_fetch(url) -> Promise<string>` while handling a request?
//!
//! Two shapes are built and driven from Node worker_threads (see test.mjs):
//!
//! * `Server` (shape A, "message pump + wasm-bindgen-futures"): the host pushes each message in via
//!   `post_message(json)`. Sync requests are answered inline. A request that needs I/O is
//!   `spawn_local`ed and its response goes out later through the `on_message` callback. No `tick`.
//! * `EffectServer` (shape B, "request -> effect -> resume"): pure sync, no futures. `post_message`
//!   returns outgoing messages plus `fetch` effects. The host performs them and calls `resume`.
//!
//! Plus `spike/fetchBlocking`, which tries to wait synchronously inside one `post_message` call
//! (poll the JsFuture in a loop) to show why a blocking sync loop cannot work.
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::pin::pin;
use std::rc::Rc;
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

use js_sys::{Function, Promise};
use lsp_server::{ErrorCode, Message, Notification, Request, RequestId, Response};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{spawn_local, JsFuture};

#[wasm_bindgen]
extern "C" {
    /// Imported from the JS global scope (the worker sets `globalThis.host_fetch`).
    /// `catch` turns a synchronous JS throw into Err instead of a trap.
    #[wasm_bindgen(catch)]
    fn host_fetch(url: &str) -> Result<Promise, JsValue>;
}

// ---------------------------------------------------------------- panic reporting

thread_local! {
    static PANIC_OUT: RefCell<Option<Function>> = const { RefCell::new(None) };
}

/// On panic, push a `spike/panic` notification through the host callback *before* the wasm trap
/// (panic=abort -> `unreachable`), so the host learns why the instance died.
fn install_panic_hook(out: Function) {
    PANIC_OUT.with(|p| *p.borrow_mut() = Some(out));
    std::panic::set_hook(Box::new(|info| {
        let msg = Message::Notification(Notification::new("spike/panic".into(), json!({ "message": info.to_string() })));
        let s = serde_json::to_string(&msg).unwrap_or_default();
        PANIC_OUT.with(|p| {
            if let Ok(p) = p.try_borrow() {
                if let Some(f) = p.as_ref() {
                    let _ = f.call1(&JsValue::NULL, &JsValue::from_str(&s));
                }
            }
        });
    }));
}

fn parse(json: &str) -> Result<Message, JsValue> {
    serde_json::from_str(json).map_err(|e| JsValue::from_str(&format!("bad message: {e}")))
}

fn url_of(req: &Request) -> String {
    req.params.get("url").and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn js_err(e: JsValue) -> String {
    e.as_string().or_else(|| js_sys::Error::from(e).message().as_string()).unwrap_or_else(|| "error".into())
}

// ---------------------------------------------------------------- shape A

struct State {
    handled: u32,
    in_flight: u32,
    cache: HashMap<String, String>,
    out: Function,
}

type Shared = Rc<RefCell<State>>;

/// Send one message to the host. Never called while a `borrow_mut` is held: the JS callback could
/// re-enter `post_message`.
fn send(st: &Shared, msg: Message) {
    let out = st.borrow().out.clone();
    let s = serde_json::to_string(&msg).expect("serialize");
    let _ = out.call1(&JsValue::NULL, &JsValue::from_str(&s));
}

#[wasm_bindgen]
pub struct Server {
    st: Shared,
}

#[wasm_bindgen]
impl Server {
    /// `on_message(json: string)` receives every outgoing message (responses, notifications).
    #[wasm_bindgen(constructor)]
    pub fn new(on_message: Function) -> Server {
        install_panic_hook(on_message.clone());
        Server { st: Rc::new(RefCell::new(State { handled: 0, in_flight: 0, cache: HashMap::new(), out: on_message })) }
    }

    /// Handle one incoming JSON-RPC message. Returns as soon as the message has been dispatched;
    /// I/O-bound requests answer later via `on_message`.
    pub fn post_message(&self, json: &str) -> Result<(), JsValue> {
        let msg = parse(json)?;
        self.st.borrow_mut().handled += 1;
        let Message::Request(req) = msg else { return Ok(()) };
        match req.method.as_str() {
            "spike/ping" => {
                let (handled, in_flight) = { let s = self.st.borrow(); (s.handled, s.in_flight) };
                send(&self.st, Message::Response(Response::new_ok(req.id, json!({ "handled": handled, "inFlight": in_flight }))));
            }
            "spike/fetch" | "spike/panicAfterFetch" => {
                let url = url_of(&req);
                let cached = self.st.borrow().cache.get(&url).cloned();
                if let Some(body) = cached {
                    send(&self.st, Message::Response(Response::new_ok(req.id, json!({ "body": body, "cached": true }))));
                    return Ok(());
                }
                let st = self.st.clone();
                let panic_after = req.method == "spike/panicAfterFetch";
                st.borrow_mut().in_flight += 1;
                spawn_local(async move {
                    let res = match host_fetch(&url) {
                        Ok(p) => JsFuture::from(p).await,
                        Err(e) => Err(e),
                    };
                    st.borrow_mut().in_flight -= 1;
                    if panic_after {
                        panic!("boom after fetch of {url}");
                    }
                    let resp = match res {
                        Ok(v) => {
                            let body = v.as_string().unwrap_or_default();
                            st.borrow_mut().cache.insert(url, body.clone());
                            Response::new_ok(req.id, json!({ "body": body, "cached": false }))
                        }
                        Err(e) => Response::new_err(req.id, ErrorCode::InternalError as i32, format!("fetch failed: {}", js_err(e))),
                    };
                    send(&st, Message::Response(resp));
                });
            }
            "spike/fetchBlocking" => {
                // Attempt to wait synchronously, as a blocking `for msg in receiver` loop would.
                let url = url_of(&req);
                let mut fut = pin!(JsFuture::from(host_fetch(&url)?));
                let waker = noop_waker();
                let mut cx = Context::from_waker(&waker);
                let spins = 2_000_000u32;
                let mut resolved = false;
                for _ in 0..spins {
                    if let Poll::Ready(_) = fut.as_mut().poll(&mut cx) {
                        resolved = true;
                        break;
                    }
                }
                send(&self.st, Message::Response(Response::new_ok(req.id, json!({ "resolved": resolved, "spins": spins }))));
            }
            "spike/panic" => panic!("boom in post_message"),
            _ => send(&self.st, Message::Response(Response::new_err(req.id, ErrorCode::MethodNotFound as i32, "unknown".into()))),
        }
        Ok(())
    }
}

fn noop_waker() -> Waker {
    const VT: RawWakerVTable = RawWakerVTable::new(|_| RawWaker::new(std::ptr::null(), &VT), |_| {}, |_| {}, |_| {});
    unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VT)) }
}

// ---------------------------------------------------------------- shape B

#[wasm_bindgen]
pub struct EffectServer {
    next_token: u32,
    pending: HashMap<u32, (RequestId, String)>,
    cache: HashMap<String, String>,
    handled: u32,
}

#[wasm_bindgen]
impl EffectServer {
    #[wasm_bindgen(constructor)]
    pub fn new(on_panic: Function) -> EffectServer {
        install_panic_hook(on_panic);
        EffectServer { next_token: 0, pending: HashMap::new(), cache: HashMap::new(), handled: 0 }
    }

    /// Returns a JSON array of outputs: `{"send": <jsonrpc>}` or `{"effect":"fetch","token":n,"url":..}`.
    pub fn post_message(&mut self, json: &str) -> Result<String, JsValue> {
        let msg = parse(json)?;
        self.handled += 1;
        let mut out = Vec::new();
        if let Message::Request(req) = msg {
            match req.method.as_str() {
                "spike/ping" => out.push(json!({ "send": Response::new_ok(req.id, json!({ "handled": self.handled, "inFlight": self.pending.len() })) })),
                "spike/fetch" => {
                    let url = url_of(&req);
                    if let Some(body) = self.cache.get(&url) {
                        out.push(json!({ "send": Response::new_ok(req.id, json!({ "body": body, "cached": true })) }));
                    } else {
                        self.next_token += 1;
                        self.pending.insert(self.next_token, (req.id, url.clone()));
                        out.push(json!({ "effect": "fetch", "token": self.next_token, "url": url }));
                    }
                }
                "spike/panic" => panic!("boom in EffectServer"),
                _ => out.push(json!({ "send": Response::new_err(req.id, ErrorCode::MethodNotFound as i32, "unknown".into()) })),
            }
        }
        Ok(Value::Array(out).to_string())
    }

    /// Feed a finished effect back. `ok=false` means `body` is the error text.
    pub fn resume(&mut self, token: u32, ok: bool, body: &str) -> Result<String, JsValue> {
        let (id, url) = self.pending.remove(&token).ok_or_else(|| JsValue::from_str("unknown token"))?;
        let resp = if ok {
            self.cache.insert(url, body.to_owned());
            Response::new_ok(id, json!({ "body": body, "cached": false }))
        } else {
            Response::new_err(id, ErrorCode::InternalError as i32, format!("fetch failed: {body}"))
        };
        Ok(json!([{ "send": resp }]).to_string())
    }
}
