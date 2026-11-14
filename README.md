# eol-scan

Finds runtimes, tools and container images in your repository that are past end of life, or close to it, using data from [endoflife.date](https://endoflife.date). It ships as a CLI (`eol-scan`), whose table output groups repeated findings by product and cycle with their locations listed beneath, and as a VS Code extension that shows the same findings as diagnostics.

Findings fall into three tiers: red (end of life reached), yellow (security support ends soon) and orange (active support ended, security fixes only).

![eol-scan running in a terminal](docs/demo/cli.svg)

![The VS Code extension showing diagnostics, inline EOL text, the tree view and the Problems panel](docs/demo/vscode.gif)

## Install

CLI:

```sh
npm install -g eol-scan
eol-scan .
```

VS Code: search for eol-scan in the VS Code marketplace.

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
