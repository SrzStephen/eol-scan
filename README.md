# eol-scan

Finds runtimes, tools and container images in your repository that are past end of life, or close to it, using data from [endoflife.date](https://endoflife.date). It ships as a CLI (`eol-scan`), whose table output groups repeated findings by product and cycle with their locations listed beneath, and as a VS Code extension that shows the same findings as diagnostics.

Findings fall into three tiers: red (end of life reached), yellow (security support ends soon) and orange (active support ended, security fixes only).

![eol-scan running in a terminal](docs/demo/cli.svg)

![The VS Code extension showing diagnostics, inline EOL text, the tree view and the Problems panel](docs/demo/vscode.gif)

## Install

CLI: download the binary for your platform from the [latest release](https://github.com/SrzStephen/eol-scan/releases/latest) and put it on your `PATH`. Binaries are named `eol-scan-<target>`:

| Platform | File |
| --- | --- |
| Linux x86_64 (glibc 2.17+) | `eol-scan-x86_64-unknown-linux-gnu` |
| Linux arm64 (glibc 2.17+) | `eol-scan-aarch64-unknown-linux-gnu` |
| macOS Intel | `eol-scan-x86_64-apple-darwin` |
| macOS Apple silicon | `eol-scan-aarch64-apple-darwin` |
| Windows x86_64 | `eol-scan-x86_64-pc-windows-msvc.exe` |

```sh
curl -fsSLO https://github.com/SrzStephen/eol-scan/releases/latest/download/eol-scan-x86_64-unknown-linux-gnu
curl -fsSLO https://github.com/SrzStephen/eol-scan/releases/latest/download/SHA256SUMS.txt
sha256sum --ignore-missing -c SHA256SUMS.txt
install -m 755 eol-scan-x86_64-unknown-linux-gnu ~/.local/bin/eol-scan
eol-scan .
```

Or build it with Cargo (Rust 1.88 or newer):

```sh
cargo install --locked --git https://github.com/SrzStephen/eol-scan eol-cli
```

The binary has no runtime dependencies. It verifies TLS against the operating system's trust store, so on Linux the usual CA bundle (the `ca-certificates` package) must be installed.

VS Code: search for eol-scan in the VS Code marketplace. The extension bundles its own scanner (compiled to WebAssembly) and does not need the CLI.

## pre-commit and CI

See [docs/pre-commit.md](docs/pre-commit.md) for prek and pre-commit hooks, plain Git hooks, husky, lefthook, GitHub Actions, GitLab CI, corporate network and offline setups.

## Configuration

Put a `.eolrc.toml` at the repository root. Command-line flags override it, and it overrides the built-in defaults.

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

To ignore a single finding inline, put `eol-ignore` in a comment on the same line or the line above.

## Differences from the TypeScript CLI (0.2.0 and earlier)

The CLI and the extension's language server were rewritten in Rust. JSON, SARIF and table output are byte-for-byte the same as the last TypeScript release on the test fixtures, but a few edge cases behave differently:

- **Symlink loops:** a symlink that points at one of its own ancestor directories is skipped. The old scanner followed it once.
- **Binary and huge files:** files containing a NUL byte are skipped silently. Files over 50 MiB are not scanned and are reported as `File is too large to scan (over 50 MiB)`.
- **Deeply nested YAML:** YAML nested more than 1000 levels deep is reported as a scan error (`recursion limit exceeded`) instead of being parsed.
- **TOML errors:** syntax errors in `.eolrc.toml` keep the same `file:line:column: Invalid TOML document:` prefix and position, but the message after it comes from the Rust TOML parser and is worded differently.
- **`ignore.file` globs:** matched with [globset](https://docs.rs/globset): `*`, `**`, `?`, `[...]` and `{a,b}` work as before, but extglobs such as `+(a|b)` and `!`-negation are not supported, and an invalid glob never matches.
- **Extension cache:** the VS Code extension keeps its endoflife.date cache in its own global storage rather than sharing the CLI cache directory (`EOL_SCAN_CACHE_DIR` still overrides both).
- **Command line:** flags, defaults and exit codes are unchanged, but `--help`, `--version` (now `eol-scan 0.3.0`) and usage errors use [clap](https://docs.rs/clap)'s wording and layout.
- **Extension trust-store errors:** an unreadable `SSL_CERT_FILE` is reported only when the extension needs to fetch. A fresh or offline cache is served without reading the trust store.
- **Distribution:** the npm package and its `eol-lsp` command are no longer updated. Install the CLI from the release binaries or with Cargo as shown above. The extension's `eol.serverPath` setting is gone, because the language server is built in.

## Building from source

Requires Rust 1.88 (pinned in `rust-toolchain.toml`; rustup installs it, with the `wasm32-unknown-unknown` target) and Node >= 22.15 for the extension.

```sh
cargo build --release -p eol-cli        # target/release/eol-scan
cargo test --workspace                  # includes the golden output tests (golden/)
```

The extension also needs `wasm-bindgen-cli` at the exact `wasm-bindgen` version in `Cargo.lock`, and `wasm-opt` from [binaryen](https://github.com/WebAssembly/binaryen/releases) (`version_133`; optional for local builds, required for `npm run package` and in CI):

```sh
cargo install --locked wasm-bindgen-cli --version 0.2.130
npm ci
npm test                                # extension unit tests
npm run package -w packages/vscode      # packages/vscode/eol-scan-<version>.vsix
```

`WASM_OPT=/path/to/wasm-opt` points the build at a `wasm-opt` that is not on your `PATH`.
