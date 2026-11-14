# eol-scan

Finds runtimes, tools and container images in your repository that are past end of life, or close to it, using data from [endoflife.date](https://endoflife.date). Not affiliated with endoflife.date.

```sh
npm install -g eol-scan
eol-scan .
```

Or without installing: `npx eol-scan .`. Requires Node.js 22.15 or later.

![eol-scan running in a terminal](https://raw.githubusercontent.com/SrzStephen/eol-scan/main/docs/demo/cli.svg)

## Usage

```
eol-scan [paths…] [--fail-on none|orange|yellow|red] [--format table|json|sarif]
         [--output <file>] [--offline] [--refresh] [--config <path>] [--today YYYY-MM-DD]
         [--debug-tls]
```

- With no paths it scans the current directory. File paths with no matching detector are skipped, so pre-commit can pass every staged filename.
- `--fail-on` defaults to `none` (report only). `--fail-on=yellow` fails on yellow or red findings.
- `--format sarif` produces output for GitHub code scanning.

Findings fall into three tiers: red (end of life reached), yellow (security support ends soon) and orange (active support ended, security fixes only).

## Configuration

Put a `.eolrc.toml` at the repository root to change tiers and thresholds, add include or exclude globs, or ignore findings with an optional expiry. To ignore one finding inline, put `eol-ignore` in a comment on the same line or the line above. Full reference: [project README](https://github.com/SrzStephen/eol-scan#configuration).

## Other binaries

`eol-lsp` is the language server used by the [EOL Scan VS Code extension](https://marketplace.visualstudio.com/items?itemName=eol-scan.eol-scan).

## pre-commit and CI

See [docs/pre-commit.md](https://github.com/SrzStephen/eol-scan/blob/main/docs/pre-commit.md).

## License

MIT
