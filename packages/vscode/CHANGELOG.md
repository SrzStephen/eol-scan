# Changelog

## Unreleased

- The language server is now Rust compiled to WebAssembly and runs in a worker thread inside the extension host; no separate Node process is spawned. If it crashes, an error is shown and it restarts.
- Removed the `eol.serverPath` setting.
- The endoflife.date cache moved to the extension's global storage (`EOL_SCAN_CACHE_DIR` still overrides it).
- Scanning is the same Rust engine as the `eol-scan` CLI, with a few edge-case differences from 0.2.0: symlinks to an ancestor directory are skipped, files containing NUL bytes are skipped, files over 50 MiB report `File is too large to scan`, YAML nested over 1000 levels reports a recursion-limit error, `.eolrc.toml` syntax errors are worded by the Rust TOML parser (same position), and `ignore.file` globs no longer support extglobs or negation. See [Differences from the TypeScript CLI](https://github.com/SrzStephen/eol-scan#differences-from-the-typescript-cli-020-and-earlier).

## 0.2.0

- CLI: the table groups repeated findings by product and cycle, with locations listed beneath, and uses colour. JSON and SARIF output are unchanged.
- CLI: on a terminal, a `fetching endoflife.date data…` progress line (stderr) while data downloads, and a footer hint about `--fail-on red` and `eol-ignore` comments.
- Status bar uses codicons (`$(shield) EOL $(error) N $(warning) N $(info) N`) and an error background when there are end-of-life findings or a warning background when there are only ending-soon findings.
- Welcome views in the End of Life tree for the clean state and for a catalog error, with a Retry action.
- New commands: `Show EOL problems` and `Show EOL summary`.
- Tree item tooltips now include a `Latest supported:` line.
- New quick fix `Upgrade <product> to <cycle>` for `.nvmrc`, `.node-version`, Dockerfile and Containerfile `FROM image:tag` lines where the cycle leads the tag, and `.python-version`, `.ruby-version` and `.java-version` files holding a bare cycle such as `3.8`. Digest-pinned images are never edited. Other files keep `Copy upgrade suggestion`.

## 0.1.0

- Initial release: diagnostics, decorations, tree view, status bar, and ignore quick fixes backed by the `eol-scan` language server.
