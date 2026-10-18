# eol-scan — End-of-Life Scanner: Design

- **Date:** 2026-10-19
- **Status:** Approved in brainstorming; awaiting written-spec review
- **Data source:** endoflife.date API v1 (`https://endoflife.date/api/v1`, schema 1.2.x)

## 1. Goal

Warn developers, in the editor and at commit time, when a repository declares or locks a
component (runtime, framework, container base image, OS, CI runner, managed cloud service)
that is end of life, has lost security support, or is about to.

### Success criteria

- Opening a repository in VS Code lists every EOL / end-of-security-support component in the
  **Problems** panel, anchored to the line that declares it, within seconds of a warm cache.
- The same findings are available to any LSP-capable editor and to a CLI / pre-commit hook,
  driven by the same code and the same committed configuration.
- Trusts the operating system's certificate store by default, so a corporate CA already
  installed on the machine works with zero configuration. `SSL_CERT_FILE` / `SSL_CERT_DIR`
  (and proxies) add further CAs.
- Hits the network at most once per cache TTL (default 48 h) per machine.

### Out of scope (v1)

- Auto-upgrading versions (no "bump" quick fix).
- Running local toolchain commands (`versionCommand`) to detect installed runtimes.
- Helm chart templates beyond `values.yaml`, Ansible, Bitbucket / Azure / Jenkins pipelines.
- Resolving floating container tags against a registry.
- Single-file executables (possible later via Node SEA / bun; no design change needed).

## 2. Tiers and classification

**What the API fields mean.** These were checked against the API v1 OpenAPI spec and live
data during planning:
- **`eol`** is the end of **security** support for most products; 207 products label the
  phase before it "Security Support".
- **`eoas`** is the end of **active** support, i.e. bug fixes. Python 3.13, Node 22 and
  Django 5.2 all have `isEoas: true` today while still getting security fixes.
- **`eoes`** (extended support) is not used in v1.

| Tier | Condition (evaluated on `today`) | Default severity | Code |
|---|---|---|---|
| 🔴 red | `isEol` or `eolFrom ≤ today`. The end of life / security support date has passed; this also covers releases past both EOL and EOAS | error | `EOL001` |
| 🟡 yellow | not red, and `eolFrom − today ≤ days` (default 30). Security support ends soon | warning | `EOL003` |
| 🟠 orange | not red/yellow, and `isEoas` or `eoasFrom ≤ today`. Active support ended; security fixes only | information | `EOL002` |
| ✅ ok | otherwise; also any release with `eolFrom = null` and `isEol = false` | — | — |
| ❔ unknown | product or cycle could not be determined | none (or hint) | `EOL000` |

Rules:
- Evaluated in the order **red → yellow → orange**; first match wins. A component losing
  security support in 25 days is more urgent than one whose bug-fix phase has ended.
- A disabled tier means findings in it are treated as **ok**, not demoted to the next tier.
- `isEoas` / `eoasFrom` are absent for products without an active-support phase; orange
  then cannot apply.
- Diagnostic `codeDescription.href` links to `https://endoflife.date/<product>`.

Message formats:
- red: `python 3.8 reached end of life on 2024-10-07 (Dockerfile FROM python:3.8-slim). Latest supported: 3.15 (until 2031-10-31).`
- yellow: `postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker-compose.yml image postgres:14). Latest supported: 18 (until 2030-11-14).`
- orange: `nodejs 22 active support ended on 2025-10-21; security fixes only until 2027-04-30 (.nvmrc 22). Latest supported: 26 (until 2029-04-30).`
- Range-sourced findings replace the subject with "…allows python 3.8, which reached end of life…".
- "Latest supported" is the newest release whose tier is ok on `today`. It is omitted if
  there is none.

## 3. Architecture

TypeScript monorepo (npm workspaces), bundled with esbuild, tested with vitest.

```
packages/
  core/                     pure library; no vscode / LSP imports
    detectors/              one module per file type
    resolver.ts             merge findings per component (precedence below)
    catalog.ts              load /products/full; build purl + alias indexes
    aliases.json            hand-maintained name → product map
    matcher.ts              version → release cycle
    classify.ts             cycle + today + config → tier
    http.ts                 undici Agent / ProxyAgent with combined CA bundle
    cache.ts                on-disk cache, ETag, TTL, stale-if-error
    config.ts               .eolrc.toml loading + JSON Schema validation
  cli/                      npm package "eol-scan"; bins: eol-scan, eol-lsp
    scan.ts                 CLI entry
    lsp/server.ts           LSP over stdio (vscode-languageserver)
    format/{table,json,sarif}.ts
  vscode/                   thin LanguageClient; bundles eol-lsp
    tree.ts  decorations.ts  statusbar.ts  quickfix.ts
schema/eolrc.schema.json
docs/pre-commit.md
.pre-commit-hooks.yaml
```

### Data flow

1. Trigger: workspace open, file save, watched-file change (300 ms debounce), manual Rescan,
   or catalog TTL expiry.
2. Collect files with detector globs (+ `include`, − `exclude`, − defaults: `node_modules`,
   `.git`, `vendor`, `.venv`, `dist`).
3. Each detector parses its file and emits `Finding[]`:
   `{ product?, purl?, name, rawVersion, source: "lock" | "versionfile" | "range" | "image" | "ci" | "iac", file, range, context }`.
4. Resolver merges findings per component and applies precedence.
5. Matcher maps product + version to a release cycle; classifier assigns the tier.
6. Ignore rules are applied (config `[[ignore]]` and inline `eol-ignore` comments).
7. Outputs:
   - LSP: `textDocument/publishDiagnostics` + `eol/inventoryChanged` notification.
   - CLI: table / json / sarif.

### Core interfaces

```ts
interface Detector {
  id: string;
  globs: string[];
  detect(file: { path: string; text: string }, ctx: DetectContext): Finding[];
}
scan(root: string, opts: { files?: string[]; config: Config; catalog: Catalog; today: Date }): ScanResult
// ScanResult = { items: InventoryItem[]; errors: ScanError[] }
// InventoryItem = Finding + { product?: string; cycle?: ReleaseCycle; tier: Tier; ignoredBy?: IgnoreRef }
```

`today` is injected everywhere (no direct `new Date()` in core) for deterministic tests.

## 4. Detectors

Use real parsers so ranges are exact: `yaml` (with CST positions), `smol-toml`, `jsonc-parser`,
`fast-xml-parser` (with position tracking), and a small Dockerfile line tokenizer.

| Category | Files | Extracts → product |
|---|---|---|
| Version files | `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.java-version`, `.tool-versions`, `mise.toml`, `.sdkmanrc`, `rust-toolchain`, `rust-toolchain.toml`, `global.json`, `go.mod` (`go`, `toolchain`) | nodejs, python, ruby, java distributions (eclipse-temurin, amazon-corretto, …), rust, dotnet, go |
| Containers | `Dockerfile*`, `Containerfile*`, `*compose*.y?ml`, Kubernetes manifests / Helm `values.yaml` (`image:` keys), `.devcontainer/devcontainer.json` | image → product; tag → cycle; OS codename in tag (`bookworm`, `jammy`, `alpine3.18`) → second finding for the base OS |
| GitLab CI | `.gitlab-ci.yml` + local `include:` (`local:` and string form) | `image:` (string or `{ name }`) at top level, under `default:`, per job; `services:` entries (string or `{ name }`) |
| Manifest runtimes (range) | `package.json` `engines.node`; `pyproject.toml` `requires-python`; `*.csproj` / `Directory.Build.props` `TargetFramework(s)`; `pom.xml` `java.version`, `maven.compiler.release/source`, spring-boot `<parent>`; `build.gradle(.kts)` toolchain `languageVersion`, `sourceCompatibility`; `composer.json` `require.php`; `Gemfile` `ruby` | runtime at lowest allowed version |
| Frameworks (locked) | `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `uv.lock`, `poetry.lock`, `Pipfile.lock`, `requirements*.txt` (pinned `==`), `Gemfile.lock`, `composer.lock`, `packages.lock.json` | dependency purl → product via catalog purl index + `aliases.json` |
| GitHub Actions | `.github/workflows/*.y?ml` | `runs-on` labels → GitHub runner products; `actions/setup-{node,python,java,go,dotnet}` version inputs, expanding `matrix` values |
| IaC | `*.tf`; `serverless.yml`; SAM / CloudFormation `template.y?ml` | `required_version` → terraform; `aws_lambda_function.runtime` / `Runtime:` → aws-lambda; `aws_db_instance` / `aws_rds_cluster` `engine` + `engine_version` → RDS products; `aws_eks_cluster.version` → amazon-eks |

### Resolution precedence (per component)

1. **Lockfile:** exact resolved version (also `Gemfile.lock` `RUBY VERSION`, `Pipfile.lock`
   `_meta.requires.python_version`).
2. **Version file:** `.nvmrc`, `.tool-versions`, etc.
3. **Manifest range:** evaluated at its **lowest allowed version** (`>=3.8` → 3.8,
   `^18.2` → 18, `~> 3.1` → 3.1); message says "allows".

Where to anchor the diagnostic:
- Locked frameworks: on the manifest line that declares the dependency, since that's what
  people edit. Fall back to the lockfile entry when the manifest has no matching line.
- Every other finding: on the line where the version appears.

### Product mapping

1. Exact purl match against the catalog identifier index (`pkg:npm/...`, `pkg:docker/...`,
   `pkg:maven/...`, …). Normalise `pkg:docker/library/x` ↔ `pkg:docker/x`.
2. `aliases.json` (e.g. docker `python` → `python`, `eclipse-temurin` → `eclipse-temurin`,
   npm `@angular/core` → `angular`, `django` → `django`, `rails` → `rails`,
   maven `org.springframework.boot:spring-boot` → `spring-boot`).
3. Otherwise → unknown.

`aliases.json` is checked against the live catalog by a nightly CI job.

### Version → cycle matching

- Normalise the raw version: strip `v` and the image tag suffix after the version
  (`3.8-slim-bookworm` → `3.8`), and map product-specific forms
  (`net6.0` → `6.0`, `v18.2.0` → `18.2.0`).
- Pick the release whose `name` is the **longest dot-boundary prefix** of the version
  (`3.12.4` → `3.12`; `20.11.1` → `20`; `22.04` → `22.04`).
- Matching order: exact release `name` (case-insensitive; this is how `aws-lambda`
  `nodejs16.x`, `github-actions-runner-images` `ubuntu-22.04` and `windows-server` `2022`
  match) → release `codename` (case-insensitive, first word: `bookworm` → debian 12) or the
  `codenames` table in `aliases.json` (ubuntu `jammy` → 22.04) → longest dot-boundary prefix →
  floating.
- Floating tags (`lts`, `latest`, `stable`, `3`) resolve to the newest matching cycle; this is
  normally ok.
- `${VAR}` / `ARG` tags: substitute the Dockerfile `ARG` default or the compose `.env` value.
  If it can't be resolved → unknown.

## 5. API client, cache, TLS

- One request: `GET {api_base_url}/products/full` (~3 MB) builds the whole catalog.
  `If-None-Match` is sent with the stored ETag; a 304 response refreshes the timestamp.
- **Cache location:** `$XDG_CACHE_HOME/eol-scan/` (or `~/.cache/eol-scan/`;
  `%LOCALAPPDATA%\eol-scan\` on Windows; `~/Library/Caches/eol-scan/` on macOS).
  Shared by the CLI, the LSP and all windows.
  Files: `catalog.json`, `meta.json` (`etag`, `fetchedAt`, `schemaVersion`, `apiBaseUrl`).
- **Writes:** temp file + atomic rename, so concurrent processes are safe.
- **TTL:** `cache_ttl_hours` (default 48). Once expired, a refresh is attempted.
  - On failure: keep using the stale cache and warn once ("data is N days old").
  - With no cache at all: CLI exit 2; LSP status-bar error; no diagnostics.
- **Schema check:** if `schema_version` doesn't start with `1.`, warn once and continue.
- **CA bundle — the operating system's trust store is the default.** The trusted roots are:
  1. **System trust store:** `tls.getCACertificates('system')`, which reads the Windows
     certificate store, the macOS keychains and the Linux OpenSSL store. This requires
     Node ≥ 22.15, which becomes the package's minimum Node version.
     - If it returns nothing (e.g. a minimal container), read the first existing Linux bundle:
       `/etc/ssl/certs/ca-certificates.crt`, `/etc/pki/tls/certs/ca-bundle.crt`,
       `/etc/ssl/ca-bundle.pem`, `/etc/ssl/cert.pem`.
     - If that also fails, fall back to Node's bundled Mozilla roots (`tls.rootCertificates`)
       and log a one-time warning.
  2. **Plus** PEMs from `SSL_CERT_FILE`.
  3. **Plus** every readable `*.pem|*.crt|*.cer` or hashed (`*.0`) file in each directory of
     `SSL_CERT_DIR` (`:` separated, `;` on Windows).
  - `SSL_CERT_FILE` / `SSL_CERT_DIR` are **added to** the system store, never replacing it.
  - Node's bundled roots are **not** included when the system store is readable, so the
    machine's trust policy is respected (e.g. removed or distrusted roots stay distrusted).
  - An unreadable file inside `SSL_CERT_DIR` is skipped and logged.
  - A missing or invalid `SSL_CERT_FILE` is a hard error.
  - `eol-scan --debug-tls` prints the trust sources used and certificate counts, for
    troubleshooting.
- **Proxy:** `HTTPS_PROXY` / `https_proxy` / `NO_PROXY` → undici `ProxyAgent` with the same CA
  bundle.
- **TLS error hints:** errors such as `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` /
  `SELF_SIGNED_CERT_IN_CHAIN` include a hint naming `SSL_CERT_FILE` / `SSL_CERT_DIR`.
- `--offline` (CLI) / an offline setting (LSP) never touches the network.

## 6. Configuration — `.eolrc.toml`

Found by walking up from the scan root (or each workspace folder) to the git root.
Parsed with `smol-toml`, then validated with `schema/eolrc.schema.json`. The schema is also
published so Taplo / Even Better TOML provide autocomplete via `#:schema`.

```toml
#:schema https://unpkg.com/eol-scan/schema/eolrc.schema.json

cache_ttl_hours = 48
unrecognised = "off"          # off | hint
include = []                  # extra globs for YAML files that may contain image: keys
exclude = []
api_base_url = "https://endoflife.date/api/v1"

[tiers.red]
enabled = true
severity = "error"            # error | warning | information | hint

[tiers.yellow]                 # security support (EOL) ends within `days`
enabled = true
severity = "warning"
days = 30

[tiers.orange]                 # active support ended; security fixes only
enabled = true
severity = "information"

[[ignore]]                    # all keys optional; at least one selector required
product = "python"
cycle = "3.9"
file = "services/legacy/**"
until = 2027-01-31
reason = "migration ticket OPS-123"
```

Precedence:
- CLI flags > `.eolrc.toml` > built-in defaults.
- VS Code `eol.*` settings override **display only**: severities, colours, decorations, tree
  grouping. Thresholds, ignores and TTL always come from the repo file, so the hook and the
  editor agree.

Ignores:
- An `[[ignore]]` entry matches when all of its given selectors match.
- An expired `until` stops the ignore, so the finding comes back.
- An entry missing `until` or `reason` is still honoured, but gets an Information diagnostic
  in `.eolrc.toml` and is listed in the CLI summary.
- Inline ignore: `eol-ignore` in a comment on the line itself or the line above
  (`#`, `//`, `<!-- -->` as the file type allows).

Config errors: a diagnostic on `.eolrc.toml` (with position); CLI exit 2.

## 7. LSP server (`eol-lsp --stdio`)

- Capabilities: diagnostics (push), `workspace/didChangeWatchedFiles`, code actions,
  `workspace/executeCommand`.
- Diagnostics: one per inventory item in an enabled tier and not ignored. Severity comes from
  config, or from the client's display override sent in `initializationOptions` /
  `workspace/didChangeConfiguration`.
- Diagnostic fields: `code` (`EOL001`–`EOL003`), `codeDescription.href`, `source: "eol-scan"`,
  `data: { product, cycle, tier }`.
- Code actions:
  - "Ignore until…" (via an `eol.ignore` command the client completes with input prompts).
  - "Add eol-ignore comment".
  - "Open on endoflife.date".
- Custom protocol:
  - request `eol/inventory` → `{ folders: [{ uri, items: InventoryItem[] }], catalog: { fetchedAt, stale } }`
  - notification `eol/inventoryChanged` (same payload; sent after each scan)
  - command `eol.refresh` (force catalog refresh), `eol.rescan`
- Multi-root: each workspace folder is scanned separately with its own config.

## 8. VS Code extension

- Activation: `workspaceContains` on detector globs, plus `onView:eol.tree`. Starts the
  bundled `eol-lsp`, or `eol.serverPath` if set.
- **Problems / squiggles:** standard diagnostics from the server.
- **Tree view** (`End of Life` view container in the Activity Bar):
  - Groups: 🔴 End of life / 🟡 Expiring soon / 🟠 Active support ended / ✅ Supported /
    ❔ Unrecognised.
  - Group by Status (default) / File / Product; the choice is remembered per workspace.
  - Multi-root: one top-level node per folder.
  - Each item shows `product cycle  file:line  milestone date (relative)`.
  - Click opens the file at the line. The tooltip shows release date, latest patch, the
    suggested upgrade target and a link.
  - Toolbar: Rescan, Refresh cache now, Group by, Open `.eolrc.toml`.
  - Context menu: Ignore until…, Ignore in this file, Copy upgrade suggestion, Open on
    endoflife.date.
  - Badge: red + yellow count. The footer shows catalog age / expiry.
- **Decorations:**
  - Gutter dot, overview-ruler mark, optional end-of-line text
    (`● EOL 2 years ago`, `● EOAS in 13 days`).
  - No extra underline; the diagnostic squiggle is enough.
  - Colours are contributed theme colours `eol.redColor` (`#e51400`), `eol.orangeColor`
    (`#f48c06`), `eol.yellowColor` (`#e5c400`), so users can change them in
    `workbench.colorCustomizations`.
- **Status bar:** `$(shield) EOL n🔴 n🟠 n🟡`; clicking it focuses the tree. When data is stale
  or offline: `$(warning) EOL data Nd old`.
- **Settings (display only):** `eol.severity.red|orange|yellow`,
  `eol.decorations.gutter|overviewRuler|inlineText`, `eol.tree.groupBy`, `eol.serverPath`,
  `eol.offline`, `eol.trace.server`.
- Published to the VS Code Marketplace and Open VSX.

## 9. CLI and pre-commit

```
eol-scan [paths…] [--fail-on none|orange|yellow|red] [--format table|json|sarif]
         [--output <file>] [--offline] [--refresh] [--config <path>] [--today YYYY-MM-DD]
         [--debug-tls]
```

- No paths → current directory. File paths with no matching detector are silently skipped,
  so pre-commit can pass every staged filename.
- `--fail-on` defaults to `none` (report only). Urgency order is orange < yellow < red, so
  `--fail-on=yellow` fails on yellow or red findings.
- `--today` exists for reproducible CI runs and tests.
- Exit codes:
  - `0`: nothing at or above `--fail-on`.
  - `1`: findings at or above `--fail-on`.
  - `2`: config, network (no usable cache) or usage error.
- Formats:
  - **table:** grouped by tier, coloured when stdout is a terminal (`NO_COLOR` respected),
    with a summary line and missing-reason ignores listed.
  - **json:** versioned (`{ "version": 1, "items": [...] }`).
  - **sarif:** SARIF 2.1.0; rules `EOL001`–`EOL003`, `level` mapped from severity.

`.pre-commit-hooks.yaml` (in this repo):

```yaml
- id: eol-scan
  name: End-of-life scan
  entry: eol-scan
  language: node
  files: <regex covering all detector globs>
  require_serial: true
```

`docs/pre-commit.md` covers:
1. Report-only setup with the pre-commit framework (staged files only).
2. Blocking: `args: [--fail-on=red]` (or orange/yellow).
3. Whole repo every commit: `pass_filenames: false`, `always_run: true`, `args: [.]`.
4. Without the framework: a plain `.git/hooks/pre-commit` script; husky and lefthook snippets.
5. CI: GitHub Actions job uploading SARIF to code scanning; GitLab CI job with `--fail-on`
   and a SARIF/JSON artifact.
6. Corporate networks: system trust store by default; `SSL_CERT_FILE`, `SSL_CERT_DIR`, `HTTPS_PROXY`/`NO_PROXY`, `--debug-tls`; pre-filled
   cache for offline CI (`eol-scan --refresh` once, cache `~/.cache/eol-scan`).

## 10. Error handling summary

| Situation | Behaviour |
|---|---|
| Network/TLS failure, stale cache present | Use stale cache; warn once with age |
| Network/TLS failure, no cache | CLI exit 2 with error + cert hint; LSP status-bar error, no diagnostics |
| Bad `SSL_CERT_FILE` | Hard error (exit 2 / status bar) |
| Unreadable file in `SSL_CERT_DIR` | Skip, log once |
| File parse error | Skip that file, log; scan continues; listed in CLI `errors` |
| Invalid `.eolrc.toml` | Diagnostic on config file; CLI exit 2; LSP falls back to defaults |
| Unknown `schema_version` major | Warn once, continue |
| Product/cycle not found | Unknown tier → tree "Unrecognised"; optional hint diagnostic |

## 11. Testing

- **Detectors:** fixture files per detector; snapshot of `Finding[]` including ranges.
- **Matcher / classifier:** a frozen catalog fixture + injected `today`. Cover each tier
  boundary (day-of, day-before, day-after), `null` dates, boolean-only `isEol`/`isEoas`,
  disabled tiers, longest-prefix matching, tag normalisation, range lower bounds.
- **Resolver:** precedence across lockfile / version file / range; diagnostic anchoring.
- **Config:** TOML parse errors with positions, schema errors, ignore matching and expiry.
- **HTTP/TLS:** local HTTPS server with a throwaway CA. Check:
  - It fails without config.
  - It passes with `SSL_CERT_FILE`, and with `SSL_CERT_DIR`.
  - The system store is the default source (system-store reader injected / stubbed).
  - The empty-system-store → Linux bundle path → bundled-roots fallback chain works.
  - System roots are kept when `SSL_CERT_*` are set.
  - The proxy path works.
- **Cache:** TTL expiry, ETag/304, stale-if-error, concurrent atomic writes.
- **CLI:** exit codes per `--fail-on`, json/sarif output validated against the SARIF schema.
- **LSP:** stdio integration test — initialize, open fixture workspace, assert diagnostics and
  `eol/inventory`.
- **VS Code:** `@vscode/test-electron` smoke test — activation, tree populated from fixture.
- **Nightly CI:** validate `aliases.json` and detector product names against the live catalog.

## 12. Delivery order

1. `core`: config, catalog/cache/http, matcher, classifier, resolver, the version-file detectors.
2. `cli`: table/json/sarif, exit codes, `.pre-commit-hooks.yaml`, `docs/pre-commit.md`.
3. Remaining detectors: containers + GitLab, manifests + lockfiles, GitHub Actions, IaC.
4. `eol-lsp`: diagnostics, code actions, inventory protocol.
5. `vscode`: client, tree view, decorations, status bar, quick fixes, packaging.
