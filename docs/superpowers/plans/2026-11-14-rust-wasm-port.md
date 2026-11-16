# Rust + WASM Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the TypeScript `packages/core` and `packages/cli` with a Rust workspace whose LSP server runs natively in a single-file CLI binary and as WASM inside the one VS Code VSIX.

**Architecture:** `eol-core` (pure logic, no I/O) is wrapped by `eol-lsp` (sync `lsp-server`, generic over a `Host` trait). `eol-cli` supplies a native `Host` and the formatters; `eol-wasm` exposes the server to a `worker_threads` worker whose TypeScript shim supplies the WASM `Host` (fetch, files, cache). The extension keeps its TypeScript UI and talks to the worker through `vscode-languageclient` custom transports. Migration is big-bang: build Rust alongside the TypeScript, prove parity with golden outputs, then delete the TypeScript core/CLI/LSP.

**Tech Stack:** Rust 1.96 (stable), `lsp-server`, `lsp-types`, `serde`/`serde_json`, `yaml-rust2`, `toml`, `quick-xml`, `jsonc-parser`, `semver`, `globset`, `ignore`, `jsonschema`, `thiserror`, `clap`, `reqwest` (rustls + platform verifier), `wasm-bindgen`, `wasm-bindgen-futures`, `wasm-pack`, `wasm-opt`; TypeScript, esbuild, vitest, `vscode-languageclient`.

**Spec:** `docs/superpowers/specs/2026-11-14-rust-wasm-port-design.md`

## Global Constraints

- Behaviour-preserving rewrite: no new features, no other editors (spec: Intent / Non-goals).
- CLI: native single-file binary on GitHub Releases for linux x64/arm64, macOS x64/arm64, windows x64.
- Extension: one platform-independent VSIX; the `.wasm` is bundled inside it; no per-platform native code.
- `eol-core` performs no I/O; everything external goes through `trait Host { fn fetch(&self, url:&str, headers:&Headers)->Result<Response>; fn read_file(&self, path:&str)->Result<String>; fn list_files(&self, globs:&[String])->Result<Vec<String>>; fn now(&self)->Timestamp }`.
- LSP server uses sync `lsp-server`, not `tower-lsp`/tokio (tokio does not target `wasm32` well).
- WASM never panics across the boundary: a panic hook logs an LSP error.
- Network and certificate errors keep today's friendly text (port of `describeNetworkError`, `packages/core/src/net/http.ts`).
- Config schema `packages/schema/eolrc.schema.json` and `packages/core/src/aliases.json` are embedded with `include_str!`.
- Custom LSP names are unchanged: `eol/inventory`, `eol/inventoryChanged`, commands `eol.server.refresh|rescan|addIgnore|openUrl`.
- The TypeScript test fixtures (`packages/core/test/fixtures/`) are the shared spec; Rust tests read them from a moved location `fixtures/` at repo root.
- TypeScript core/CLI/LSP are deleted only after the golden parity gate (Task 14) passes.

## Review Focus

1. Non-ASCII / CRLF / tab-indented files: LSP `character` offsets are UTF-16 code units; detector ranges must match TS behaviour on them.
2. Empty, binary, or huge manifest/lockfile files: skipped or reported as a `ScanError`, never a crash or hang.
3. Malformed YAML/TOML/XML/JSON: one file's parse failure yields a `ScanError` for that file and the scan continues.
4. Offline / catalog fetch failure with a stale cache: diagnostics still published from cache, `catalog.stale = true`, friendly message surfaced.
5. Worker crash or WASM panic mid-session: extension shows an error and restarts the worker instead of silently going dead.

---

## File Structure

```
Cargo.toml                         workspace
fixtures/                          moved from packages/core/test/fixtures (repos, catalog.json, tls)
golden/                            JSON/SARIF/table output captured from the TS CLI
crates/eol-core/src/
  lib.rs types.rs dates.rs ranges.rs position.rs
  yaml.rs                          YAML with source positions
  matcher.rs classify.rs messages.rs catalog.rs
  config/{mod,defaults,ignore,append}.rs
  detectors/{mod,types,products,...one file per TS detector}.rs
  engine/{mod,collect,inline_ignore,resolve,scan}.rs
  host.rs net_error.rs
crates/eol-lsp/src/{lib,server,diagnostics,code_actions,commands,workspace,protocol}.rs
crates/eol-cli/src/{main,host,tls,cache,run}.rs  + format/{table,json,sarif}.rs
crates/eol-wasm/src/lib.rs
packages/vscode/src/{worker-transport,wasm-worker,client}.ts   (modified/new)
.github/workflows/{ci,release,nightly}.yml                     (modified)
```

---

### Task 1: Workspace scaffold and golden capture

**Files:**
- Create: `Cargo.toml`, `crates/*/Cargo.toml`, `crates/eol-core/src/lib.rs`, `rust-toolchain.toml`
- Move: `packages/core/test/fixtures/` → `fixtures/` (update TS test imports)
- Create: `golden/*` via `scripts/capture-golden.mjs`

**Interfaces:**
- Produces: workspace crates `eol-core`, `eol-lsp`, `eol-cli`, `eol-wasm`; `fixtures/repos/*`; golden files `golden/<repo>.{json,sarif,txt}` produced by the TS CLI with a frozen `--today` and the fixture catalog.

- [ ] **Step 1:** Create the workspace with the four crates (empty `lib.rs`/`main.rs`), `rust-toolchain.toml` pinning stable + `wasm32-unknown-unknown`.
- [ ] **Step 2:** `git mv` fixtures to repo root; fix TS test paths; run `npm test` — expect PASS.
- [ ] **Step 3:** Write `scripts/capture-golden.mjs`: for each dir in `fixtures/repos/*`, run the built TS CLI offline against `fixtures/catalog.json` with fixed today `2026-01-01`, emit json, sarif, table to `golden/`.
- [ ] **Step 4:** Run `node scripts/capture-golden.mjs`; expect golden files for every fixture repo; commit.
- [ ] **Step 5:** `cargo check --workspace` expect PASS; commit `chore: add Rust workspace and golden outputs`.

### Task 2: Risk spikes (throwaway, answer before building on them)

**Files:**
- Create: `spikes/yaml-positions/`, `spikes/wasm-fetch/` (labelled throwaway; deleted in Task 14)

- [ ] **Step 1 (YAML):** Parse `fixtures/repos/**/*.yml`/`.yaml` with `yaml-rust2` using its marker API; assert every scalar's (line, UTF-16 col) equals the position the TS `util/yaml.ts` + `position.ts` report for the same scalars. Write the result (works / needs a custom scanner) to `spikes/yaml-positions/RESULT.md`.
- [ ] **Step 2 (WASM fetch):** In `eol-wasm`, build a minimal `lsp-server`-style loop compiled to `wasm32` that calls an imported async `host_fetch(url) -> Promise<string>` and returns it in an LSP response; drive from a Node `worker_threads` test. Record in `RESULT.md` whether the sync loop + `wasm-bindgen-futures` works or whether the server must be restructured as "request → effect → resume".
- [ ] **Step 3:** If either result is negative, update spec §2/§3 and stop for review before Task 3. Commit.

### Task 3: Core primitives — types, dates, ranges, positions

**Files:**
- Create: `crates/eol-core/src/{types,dates,ranges,position}.rs`
- Test: `crates/eol-core/tests/{dates,ranges}.rs` ported from `packages/core/test/{dates,ranges}.test.ts`

**Interfaces:**
- Produces: serde types mirroring `types.ts` (`Tier`, `Severity`, `Source`, `Ecosystem`, `Position{line,character}`, `Range`, `Release`, `Product`, `TierConfig`, `Classification`) with identical JSON field names (camelCase); `fn utf16_col(line:&str, byte_idx:usize)->u32`; `fn range_at(text:&str, line:u32, start_byte:usize, len:usize)->Range`; `fn find_on_line(text:&str, line:u32, needle:&str)->Option<Range>`; date helpers equal to `dates.ts`.

- [ ] **Step 1:** Port `dates.test.ts` and `ranges.test.ts` plus new tests `utf16_col("é😀x", 6) == 3` and CRLF line handling.
- [ ] **Step 2:** Run `cargo test -p eol-core` — expect FAIL (undefined).
- [ ] **Step 3:** Implement with the signatures above.
- [ ] **Step 4:** Run tests — expect PASS. Commit.

### Task 4: YAML-with-positions utility

**Files:**
- Create: `crates/eol-core/src/yaml.rs`
- Test: `crates/eol-core/tests/yaml.rs` (cases ported from the spike and `detectors/yaml-images.test.ts`)

**Interfaces:**
- Consumes: `position.rs` (Task 3), spike result (Task 2).
- Produces: `struct YamlNode`; `fn parse_yaml(text:&str)->Result<YamlDoc, YamlError>` where scalar nodes carry `Range` in UTF-16 coordinates; multi-document streams supported; `YamlDoc::walk(&self, f:&mut impl FnMut(&Path, &YamlNode))`.

- [ ] **Step 1:** Write tests: scalar position in block map, quoted scalar range excludes quotes (as TS does), multi-doc `---`, anchors/aliases don't crash, malformed YAML returns `Err`.
- [ ] **Step 2–4:** Run (FAIL), implement per spike outcome (yaml-rust2 markers or custom scanner), run (PASS). Commit.

### Task 5: Matcher, classify, messages, catalog

**Files:**
- Create: `crates/eol-core/src/{matcher,classify,messages,catalog}.rs`, `crates/eol-core/data/aliases.json` (copied)
- Test: ports of `matcher/classify/messages/catalog/check-aliases.test.ts`

**Interfaces:**
- Consumes: Task 3 types.
- Produces: `fn match_cycle(p:&Product, version:&str, codenames:&[(String,String)])->Option<&Release>`; `fn classify(r:&Release, today:&str, t:&TierConfig)->Classification`; `fn format_message(i:&MessageInput)->String`, `fn unknown_message(name,raw,ctx,known:bool)->String`, `fn latest_supported(p:&Product, today:&str)->Option<&Release>`; `struct Catalog { fn build(raw:RawCatalogFile)->Catalog; fn get(&self,&str)->Option<&Product>; fn resolve(&self, Ecosystem, &str)->Option<&Product>; fn codenames(&self,&str)->Vec<..> }`.

- [ ] **Step 1:** Port tests with exact expected strings from the TS tests (messages are user-visible copy: assert byte-for-byte).
- [ ] **Step 2–4:** FAIL → implement → PASS. `semver` crate for range logic; verify against `ranges.test.ts` odd cases (`^`, `~`, `>=x <y`, wildcards). Commit.

### Task 6: Config — defaults, load/validate, ignore, append

**Files:**
- Create: `crates/eol-core/src/config/{mod,defaults,ignore,append}.rs`
- Test: ports of `config.test.ts`, `ignore.test.ts`

**Interfaces:**
- Produces: `struct Config` (same keys as README: `cache_ttl_hours, unrecognised, include, exclude, api_base_url, tiers, ignore`); `fn load_config(toml:&str)->Result<Config, Vec<ConfigError>>` (errors carry line numbers; schema embedded; `until` TOML dates accepted); `fn match_ignore(item:&IgnoreKey, rules:&[IgnoreRule], today:&str)->Option<MatchedRule{index,line,reason}>`; `fn append_ignore(toml:&str, rule:&AddIgnoreArgs)->String` preserving existing formatting/comments.

- [ ] **Step 1:** Port tests; add: unknown key error message equals TS, expired `until` ignored, `append_ignore` keeps trailing comments.
- [ ] **Step 2–4:** FAIL → implement (`toml_edit` for append) → PASS. Commit.

### Task 7: Detector framework + version files, Dockerfile, image refs, YAML-image family

**Files:**
- Create: `crates/eol-core/src/detectors/{mod,types,products,version_files,dockerfile,image_ref,yaml_images,devcontainer,gitlab_ci,github_actions}.rs`
- Test: ports of `detectors/{version-files,image-ref,yaml-images,iac}.test.ts` and relevant `fixtures/repos`

**Interfaces:**
- Produces: `struct Finding` (fields as `detectors/types.ts`); `struct SourceFile{path,text}`; `trait DetectContext{ fn read_file(&self,&str)->Option<String> }`; `trait Detector { fn id(&self)->&str; fn globs(&self)->&[&str]; fn detect(&self, f:&SourceFile, ctx:&dyn DetectContext)->Vec<Finding> }`; `fn all_detectors()->Vec<Box<dyn Detector>>` (registry order identical to TS `allDetectors`); `DETECTOR_PRODUCTS`.

- [ ] **Step 1:** Port tests per detector with exact expected `Finding` values (including ranges) from TS tests; add a Dockerfile with CRLF + a non-ASCII comment before the `FROM`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`cargo test -p eol-core detectors::`). Commit per two detectors.

### Task 8: Manifests and lockfiles (node, python, ruby, php, js/python/ruby/php/nuget lockfiles)

**Files:**
- Create: `crates/eol-core/src/detectors/{node_manifest,python_manifest,ruby_manifest,php_manifest,js_lockfiles,python_lockfiles,ruby_lockfile,php_lockfile,nuget_lockfile}.rs`, `detectors/util/{json_deps,manifest_anchor}.rs`
- Test: ports of `manifests/js-lockfiles/other-lockfiles.test.ts`

**Interfaces:**
- Consumes: Task 7 `Detector`, `json_deps` over `jsonc-parser` with positions.
- Produces: detectors registered in `all_detectors()`; `finding.anchor` pointing at the manifest line for lockfile findings (as TS).

- [ ] **Step 1–4:** Port tests (assert `anchor`, `optional`, `source`), FAIL → implement → PASS. Include test: 20 MB lockfile fixture generated in-test parses under a bounded time (guard against quadratic scans). Commit.

### Task 9: JVM/.NET/IaC detectors (maven, gradle, dotnet-project, terraform, serverless-sam)

**Files:**
- Create: `crates/eol-core/src/detectors/{maven,gradle,dotnet_project,terraform,serverless_sam,util/java_version}.rs`
- Test: ports of `jvm-dotnet.test.ts`, `iac.test.ts`

- [ ] **Step 1–4:** Port tests, FAIL, implement (`quick-xml` with byte offsets → UTF-16 positions), PASS. Malformed XML returns no findings and does not panic (test). Commit.

### Task 10: Engine — collect, inline ignore, precedence, scan, Host

**Files:**
- Create: `crates/eol-core/src/engine/{mod,collect,inline_ignore,resolve,scan}.rs`, `host.rs`, `net_error.rs`
- Test: ports of `engine/scan.test.ts`, `inline-ignore.test.ts`, `http.test.ts` (error-text part)

**Interfaces:**
- Consumes: Tasks 5–9.
- Produces: `trait Host` (Global Constraints, verbatim); `struct InventoryItem`, `ScanError`, `ScanResult` serde-identical to `scan.ts`; `fn scan(host:&dyn Host, opts:&ScanOptions)->ScanResult` where `ScanOptions{root:String, files:Option<Vec<String>>, config:Config, catalog:&Catalog, today:String}`; `fn describe_network_error(&NetError)->String`; `fn has_inline_ignore(text:&str, line:u32)->bool`.

- [ ] **Step 1:** Port `scan.test.ts` using an in-memory `Host` over `fixtures/repos`; add tests for: one malformed file yields a `ScanError` and other files still scan; unreadable file yields `"Could not read file"`.
- [ ] **Step 2–4:** FAIL → implement (sort order identical to `scan.ts`) → PASS. Commit.

### Task 11: eol-cli — host, TLS, cache, formatters, entry point

**Files:**
- Create: `crates/eol-cli/src/{main,run,host,tls,cache}.rs`, `format/{table,json,sarif}.rs`
- Test: `crates/eol-cli/tests/{golden,table,sarif,tls,cache}.rs` (ports of `run/sarif/table/cache/tls.test.ts`)

**Interfaces:**
- Consumes: `eol_core::{scan, Host, Config}`.
- Produces: binary `eol-scan` with the same flags and exit codes as `packages/cli/src/run.ts` (read it and copy the flag table into `--help` tests); `NativeHost: Host` (reqwest + rustls platform verifier, `HTTP(S)_PROXY`/`NO_PROXY`, `SSL_CERT_FILE`/`SSL_CERT_DIR`, on-disk cache with `cache_ttl_hours`); `fn build_ca_bundle(deps)->CaBundle` port of `tls.ts` semantics (same warnings text).

- [ ] **Step 1:** Write `tests/golden.rs`: for each `golden/<repo>` run `eol-scan --offline --today 2026-01-01 --catalog fixtures/catalog.json` in json/sarif/table and diff against golden — expect FAIL.
- [ ] **Step 2–4:** Implement until golden, flag, and exit-code tests PASS. Commit.
- [ ] **Step 5:** `cargo build --release -p eol-cli` and run `./target/release/eol-scan docs/demo/project`; expect findings matching `docs/demo/cli.svg`.

### Task 12: eol-lsp — server, diagnostics, code actions, commands

**Files:**
- Create: `crates/eol-lsp/src/{lib,server,diagnostics,code_actions,commands,workspace,protocol}.rs`
- Test: `crates/eol-lsp/tests/{server,diagnostics,code_actions}.rs` (ports of `packages/cli/test/lsp/*.test.ts` over an in-memory `Connection::memory()`)

**Interfaces:**
- Consumes: `eol_core::{scan, Host}`.
- Produces: `fn run_server(conn: lsp_server::Connection, host: Rc<dyn Host>, deps: ServerDeps)->Result<()>`; `ServerDeps{debounce_ms, catalog_check_ms}`; custom request `eol/inventory` returning `InventoryPayload`, notification `eol/inventoryChanged`, `workspace/executeCommand` for the four commands; `DiagnosticData` in `Diagnostic.data` exactly as `protocol.ts`; `DisplaySettings` from `initializationOptions`.

- [ ] **Step 1:** Port each TS LSP test; add: stale-cache catalog yields diagnostics + `catalog.stale=true` (Review Focus 4).
- [ ] **Step 2–4:** FAIL → implement (timers via `Host::now`/message-loop ticks, not threads, so it works in WASM) → PASS. Commit.

### Task 13: eol-wasm and extension integration

**Files:**
- Create: `crates/eol-wasm/src/lib.rs`, `packages/vscode/src/{wasm-worker,worker-transport}.ts`, `packages/vscode/build.mjs` changes
- Modify: `packages/vscode/src/client.ts`, `packages/vscode/package.json` (drop `vscode-languageclient/node` server module path; keep `eol.serverPath` setting removed with migration note in README), `packages/vscode/test/smoke/*`
- Test: `packages/vscode/test/unit/worker-transport.test.ts`, existing smoke test

**Interfaces:**
- Produces (Rust): `#[wasm_bindgen] pub struct Server { new(host:JsHost)->Server; post_message(&mut self, json:&str); }` calling back `on_message(json)`; panic hook posts an `window/logMessage` error then an `eol/fatal` notification.
- Produces (TS): `createWorkerTransports(worker:Worker): MessageTransports`; `client.ts` `createClient` builds `LanguageClient` with `() => Promise<MessageTransports>`; JS host implements `fetch` (undici with the existing CA/proxy logic moved from `packages/core/src/net`), `readFile`/`listFiles` over `vscode.workspace.fs`, cache in `context.globalStorageUri`.

- [ ] **Step 1:** Unit test `worker-transport`: messages round-trip; worker `error`/`exit` rejects pending requests and triggers restart (Review Focus 5); `eol/fatal` surfaces an error notification.
- [ ] **Step 2–4:** FAIL → implement → PASS. `wasm-pack build --target nodejs --release crates/eol-wasm` then `wasm-opt -Oz`; esbuild copies `eol_wasm_bg.wasm` into `dist/`.
- [ ] **Step 5:** `npm run test:smoke` in `packages/vscode`: expect PASS with diagnostics from the WASM server on `docs/demo/project`.
- [ ] **Step 6:** Run `vsce package` and confirm the VSIX contains the `.wasm` and no native `.node`/platform binaries. Commit.

### Task 14: Cut-over, release workflows, docs

**Files:**
- Delete: `packages/core`, `packages/cli`, `packages/vscode/src` TS LSP leftovers, `spikes/`
- Modify: `.github/workflows/{ci,release,nightly}.yml`, `README.md`, `docs/pre-commit.md`, `packages/schema/` location references, `package.json` workspaces
- Test: CI run on the branch

**Interfaces:**
- Produces: CI jobs: `cargo test --workspace`, `cargo clippy -D warnings`, wasm build, golden parity, VSIX build + smoke; release job building the five CLI targets (cross/`cargo-zigbuild` as needed), uploading `eol-scan-<target>[.exe]` and checksums to the GitHub Release, and attaching the VSIX.

- [ ] **Step 1:** Parity gate: run TS CLI and Rust CLI on every fixture repo (all three formats); expect zero diff. Do not proceed on any diff.
- [ ] **Step 2:** Delete the TypeScript core/CLI/LSP and spikes; fix workspaces; `npm test` (extension unit) and `cargo test --workspace` PASS.
- [ ] **Step 3:** Update workflows; push branch and confirm CI green on all five targets.
- [ ] **Step 4:** Update README/pre-commit docs: install via release binary or `cargo install`; remove `npm i -g eol-scan` and the `eol.serverPath` setting. Commit and open a draft PR.

---

## Self-review

- **Spec coverage:** §1 layout → File Structure/Task 1; §2 core/Host/crate map → Tasks 3–10; §3 extension runtime → Task 13; §4 errors → Tasks 10, 13; §5 testing/cut-over → Tasks 1, 11, 14; §6 build/release → Task 14; Risks → Task 2 (YAML positions, async fetch) and Task 14 (golden gate).
- **Known gap to resolve while executing:** detector source files (`*.ts`) are the behavioural source of truth for per-detector edge cases; each detector step must read the TS file and its test, not only this plan. Task 11's flag table must be copied from `packages/cli/src/run.ts`.
