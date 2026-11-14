# Spike: async host fetch from a wasm LSP server (THROWAWAY, deleted in Task 14)

## Verdict

**Works with "sync per-message pump + wasm-bindgen-futures". No request -> effect -> resume state
machine is needed.** A *blocking* loop (`for msg in connection.receiver`, or any wait on the JS promise
inside one call) cannot work, as shown below. Spec §3 already says "the server loop runs per
message", so the spec needs no change. Precision for Task 12/13: on wasm, `lsp-server` is used only
for its `Message`/`Request`/`Response` types (0.7.9 compiles to wasm32 cleanly). Its
`Connection`/stdio/channel loop is native-only.

Evidence: `./build.sh` (cargo build wasm32 release, `wasm-bindgen --target nodejs`, `node --test test.mjs`):
**12/12 pass**. Every scenario runs in a fresh `worker_threads` Worker with a mocked `host_fetch`
(setTimeout + `?delay=`, `fail://` rejects, no network).

| scenario | A: pump + futures | B: effect/resume |
|---|---|---|
| fetch body round-trips into the LSP response | pass | pass |
| 2nd and 3rd messages while a fetch is pending: ping answered at once with `inFlight: 2`, responses arrive `[ping, fast, slow]` (no deadlock, out of order) | pass | pass |
| state written after the `.await` (cache) is seen by the next message | pass | pass |
| rejected host promise -> JSON-RPC error `-32603` | pass | pass |
| panic in `post_message` -> `spike/panic` notification (hook) + `RuntimeError: unreachable` caught by the worker shim | pass | pass |
| panic inside a `spawn_local` future -> hook notification + worker `uncaughtException` (`RuntimeError: unreachable`). The worker stays alive and does not exit silently | pass | n/a |
| `spike/fetchBlocking`: poll the `JsFuture` 2,000,000 times inside one `post_message` call -> `resolved: false`. The worker is still alive afterwards | demonstrates the negative | n/a |

Why blocking fails: wasm32-unknown-unknown runs on the worker's single JS thread. The promise from
`host_fetch` can only settle (timer, I/O, microtask) after control returns to the JS event loop, so
any wait inside wasm deadlocks. The only blocking alternative is `Atomics.wait` on a
SharedArrayBuffer with the fetch done on *another* thread. That is more moving parts, and not recommended.

## Recommended server structure for Task 12/13

Shape A, the exact wasm-bindgen API that worked (`src/lib.rs`):

```rust
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch)]                       // a sync JS throw -> Err, not a trap
    fn host_fetch(url: &str) -> Result<js_sys::Promise, JsValue>;   // resolves to a string
}

#[wasm_bindgen]
pub struct Server { st: Rc<RefCell<State>> }     // State holds `out: js_sys::Function`

#[wasm_bindgen]
impl Server {
    #[wasm_bindgen(constructor)]
    pub fn new(on_message: js_sys::Function) -> Server;      // also installs the panic hook
    pub fn post_message(&self, json: &str) -> Result<(), JsValue>;  // one JSON-RPC message in
}
// I/O request: spawn_local(async move { JsFuture::from(host_fetch(&url)?).await ... send(&st, resp) })
// outgoing: on_message.call1(&JsValue::NULL, &JsValue::from_str(&json))
```

- **No `tick`.** wasm-bindgen-futures drives `spawn_local` futures through `queueMicrotask`. The host only
  calls `post_message` and listens on the callback.
- `post_message` takes **`&self`**, with interior `Rc<RefCell<_>>`. With `&mut self`, a re-entrant call
  (the callback synchronously posts back) and any call after a panic throws wasm-bindgen's
  "recursive use of an object" error (seen in B, below).
- **Never hold a `RefCell` borrow across `.await` or while calling `on_message`.** `send()` clones the
  `Function` out of the borrow first.
- Core logic that needs `Host::fetch` should be `async fn`. On wasm it runs under `spawn_local`. Natively
  `eol-lsp` can run the same futures with a blocking executor (e.g. `pollster`) inside its
  `lsp-server` loop or worker threads (not exercised here). After an await, re-check document
  versions: a `didChange` can be processed while a fetch is pending.
- `host_fetch` was a global import (`globalThis.host_fetch = ...` in the worker). Passing a host
  object to the constructor would avoid the global. That variant is untested but equivalent.

Shape B (`EffectServer`: `post_message(&mut self, json) -> String` returns `[{send}|{effect:"fetch",token,url}]`,
`resume(&mut self, token, ok, body) -> String`) also works. It needs no futures, but it pushes a state machine
into every I/O-using handler in core. Keep it as the fallback only if async in core proves painful.

## Panics: treat as fatal, restart the worker

wasm32-unknown-unknown is `panic = abort`: a panic is an `unreachable` trap. The trap leaves held borrows
and the shadow stack pointer as they were. Observed:
- A (`&self`): a ping after the trap *was* answered (`handled: 2`). The shared borrow leaked but
  shared borrows still succeed. This is luck, not safety. A panic while a `borrow_mut` is held would
  poison every later call.
- B (`&mut self`): every later call throws `recursive use of an object detected which would lead to
  unsafe aliasing in rust`. The instance is dead.

So Task 12/13 should: (1) install a panic hook that reports the message through the callback
before the trap (done here as a `spike/panic` notification; the product should use
`window/logMessage` or a custom crash notification); (2) in the worker shim, wrap `post_message`
in try/catch **and** add `process.on('uncaughtException')` (Node) / `self.onerror` (web worker),
because a panic inside a `spawn_local` future surfaces there, not from `post_message`; (3) on
either, post a crash message to the extension and terminate/restart the worker
(vscode-languageclient's restart handling).

## Packaging notes

- `--target nodejs` emits CommonJS (`require('fs').readFileSync` of the .wasm). The repo root
  `package.json` is `"type": "module"`, so the output dir needs `{"type":"commonjs"}` (build.sh writes
  it) or load it via `createRequire`. A browser web-extension worker would need `--target web` +
  `initSync` instead.
- Toolchain: `wasm-bindgen-cli 0.2.130` installed with `cargo install --locked`. It must equal the
  `wasm-bindgen` crate version (pinned `=0.2.130`). Unoptimised (no wasm-opt) release `.wasm` is 239 KB,
  including serde_json and lsp-server types.
