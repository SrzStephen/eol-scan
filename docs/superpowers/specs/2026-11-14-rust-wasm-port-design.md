# Rust + WASM port: design

Date: 2026-11-14

## Intent

Rewrite the eol-scan logic (currently ~7.3k lines of TypeScript across `packages/core`, `packages/cli`) in Rust.

- **Why:** the author wants the code in Rust, and wants one core shared by every frontend.
- **CLI:** ships as a native single-file binary on GitHub Releases.
- **VS Code extension:** ships as one platform-independent VSIX. The same Rust server is compiled to WASM and bundled in it.
- **Success criteria:**
  - Behaviour matches today's (the TypeScript test fixtures are the spec).
  - One VSIX works on all platforms.
  - CLI binaries are produced for linux x64/arm64, macOS x64/arm64 and windows x64.
- **Non-goals:** new features, support for editors other than VS Code.

Decisions made during brainstorming:
- The CLI is a native binary; the extension uses WASM.
- LSP is kept: the Rust LSP server is the single core, run natively by the CLI and as WASM by the extension.
- Migration is big-bang: build the Rust side with its own tests, validate against the TypeScript output, then cut over and delete the TypeScript core, CLI and LSP.

## 1. Workspace layout

```
crates/
  eol-core/   pure logic, no I/O; builds native and wasm32
  eol-lsp/    lsp-server based server, generic over a Host trait
  eol-cli/    native binary: clap, walkdir/ignore, reqwest, formatters
  eol-wasm/   wasm-bindgen shell exposing the server as a message pump
packages/vscode/  TypeScript only: UI, worker shim, vscode-languageclient
```

`packages/core` and `packages/cli` are deleted at cut-over.

## 2. Core and the Host seam

`eol-core` contains:
- detectors (Dockerfile, GitHub Actions, GitLab CI, Terraform, Gradle, Maven, .NET, JS/Python/Ruby/PHP manifests and lockfiles, version files, devcontainer, SAM, image refs),
- matcher and aliases,
- `ranges`,
- config load and validation,
- inline and config ignores,
- tier classification (red / yellow / orange),
- `messages`.

Crate mapping:

| Today | Rust |
|---|---|
| YAML parser | `yaml-rust2` or `serde_yaml` (must expose source positions) |
| `smol-toml` | `toml` |
| `fast-xml-parser` | `quick-xml` |
| `jsonc-parser` | `jsonc-parser` crate |
| `semver` | `semver` |
| `picomatch` / `tinyglobby` | `globset` + `ignore` |
| `ajv` | `jsonschema` |

`eolrc.schema.json` and `aliases.json` are embedded with `include_str!`.

The engine depends only on:

```rust
trait Host {
    fn fetch(&self, url: &str, headers: &Headers) -> Result<Response>;
    fn read_file(&self, path: &str) -> Result<String>;
    fn list_files(&self, globs: &[String]) -> Result<Vec<String>>;
    fn now(&self) -> Timestamp;
}
```

- **CLI host:** `reqwest` with rustls and the platform certificate verifier, `HTTP(S)_PROXY`/`NO_PROXY`, `SSL_CERT_FILE`/`SSL_CERT_DIR`, and the on-disk cache.
- **WASM host:** functions imported from JS. The worker's TypeScript shim performs `fetch` (keeping today's proxy and CA behaviour) and workspace file access; the cache lives in `globalStorage`.

## 3. Extension runtime

- At activation the extension spawns a `worker_threads` worker that loads `eol.wasm`.
- A `MessageTransports` adapter connects `vscode-languageclient` to the worker (JSON-RPC both ways).
- Custom LSP commands and notifications (inventory etc.) are unchanged, so tree, decorations, status bar and quick fixes stay as TypeScript with minimal edits.
- Async HTTP: `Host::fetch` crosses the WASM boundary via `wasm-bindgen-futures`; the server loop runs per message.
- The server uses the sync `lsp-server` crate rather than `tower-lsp`, because tokio compiles poorly to `wasm32`.

## 4. Error handling

- `Result` with `thiserror` types in the core.
- Network and certificate errors keep today's friendly messages (equivalent of `describeNetworkError`).
- The WASM module never panics across the boundary: a panic hook turns panics into logged LSP errors.

## 5. Testing and cut-over

- Port the TypeScript test cases to Rust unit and integration tests, sharing fixtures.
- Golden tests compare JSON/SARIF/table output of the TypeScript CLI against the Rust CLI before the TypeScript code is deleted.
- LSP tests drive `eol-lsp` natively over an in-memory transport.
- The existing VS Code smoke test runs against the WASM build.

## 6. Build and release

- CI builds the native CLI matrix and attaches binaries to GitHub Releases.
- The VSIX build runs `wasm-pack` and `wasm-opt`, bundling the `.wasm` into the single VSIX.
- `docs/pre-commit.md` and the README are updated to point at the binary (or `cargo install`).

## Risks

- Source positions from Rust YAML/XML parsers differ from the TypeScript ones; the detectors depend on exact ranges. Highest-risk part of the port; port the YAML/range utilities first and prove them against fixtures.
- Async fetch inside a sync LSP loop across the WASM boundary needs an early spike.
- Big-bang migration defers integration risk; mitigate with the golden tests above.
