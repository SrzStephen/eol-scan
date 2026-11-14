# EOL Scan for VS Code

Finds runtimes, tools and container images in your workspace that are past end of life, or close to it, and flags them where they are declared. Lifecycle data comes from [endoflife.date](https://endoflife.date). This extension is not affiliated with or endorsed by endoflife.date.

It reads files such as `.nvmrc`, `.python-version`, `.tool-versions`, `Dockerfile`, compose files, Helm values, `package.json` engines, `pyproject.toml`, `go.mod`, `global.json`, `*.csproj`, `pom.xml`, Terraform and CI workflows.

![Diagnostics, inline EOL text, the tree view and the Problems panel in VS Code](https://raw.githubusercontent.com/SrzStephen/eol-scan/main/docs/demo/vscode.gif)

## Features

- **Diagnostics** on the line that declares the version, with a squiggle and a Problems-panel entry.
- **Three tiers:** red (end of life reached), orange (active support ended, security fixes only) and yellow (security support ends soon).
- **Gutter icons, overview-ruler marks and inline text** such as `● EOL 2 years ago` or `● EOAS in 13 days`.
- **Tree view** in the activity bar, grouped by status, file or product.
- **Quick fixes:** ignore a finding until a date, or in this file, written to `.eolrc.toml`.
- **Copy upgrade suggestion** and **open on endoflife.date** from the tree.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `eol.severity.red` / `orange` / `yellow` | `error` / `information` / `warning` | Diagnostic severity per tier |
| `eol.decorations.gutter` / `overviewRuler` / `inlineText` | `true` | Toggle each decoration |
| `eol.tree.groupBy` | `status` | `status`, `file` or `product` |
| `eol.offline` | `false` | Never fetch data from endoflife.date |
| `eol.serverPath` | empty | Custom language server module (machine scope) |
| `eol.trace.server` | `off` | Trace client/server messages |

Colours can be changed through `workbench.colorCustomizations` (`eol.redColor`, `eol.orangeColor`, `eol.yellowColor`).

## Configuration file

Put a `.eolrc.toml` at the repository root to change tiers, thresholds, includes and excludes, or to ignore findings. See the [project README](https://github.com/SrzStephen/eol-scan#configuration) for the full format. The same file is used by the `eol-scan` CLI, which you can run in CI and pre-commit.

## Network

The extension downloads lifecycle data from `https://endoflife.date/api/v1` and caches it. Set `eol.offline` to stop all requests. No workspace contents are sent anywhere.

## License

MIT
