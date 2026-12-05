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
eol-scan [paths…] [--fail-on none|orange|yellow|eoss|red] [--format table|json|sarif]
         [--output <file>] [--offline] [--refresh] [--config <path>] [--today YYYY-MM-DD]
         [--tfstate <file|->]… [--debug-tls]
```

- With no paths it scans the current directory. File paths with no matching detector are skipped, so pre-commit can pass every staged filename.
- `--fail-on` defaults to `none` (report only). `--fail-on=yellow` fails on yellow, eoss or red findings.
- Behaviour change: releases on paid extended support (EKS, RDS, AKS and similar) are now reported as `eoss`, not red, so `--fail-on red` no longer fails on them. Use `--fail-on eoss`, or set `tiers.eoss.enabled = false` to restore the old behaviour.
- `--tfstate <file>` (repeatable) also scans a Terraform state file or `terraform show -json` output; `-` reads stdin. `*.tfstate` files in the scanned tree are read automatically.
- `--format sarif` produces output for GitHub code scanning.

Findings fall into four tiers: red (end of life reached), eoss (standard support ended, paid extended support remains), yellow (security support ends soon) and orange (active support ended, security fixes only).

## Configuration

Put a `.eolrc.toml` at the repository root to change tiers and thresholds, add include or exclude globs, or ignore findings with an optional expiry. To ignore one finding inline, put `eol-ignore` in a comment on the same line or the line above. The scanner also covers Terraform, CloudFormation, Bicep/ARM, Ansible, GitLab CI and retired AI model ids. Full reference: [project README](https://github.com/SrzStephen/eol-scan#configuration).

## Other binaries

`eol-lsp` is the language server used by the [EOL Scan VS Code extension](https://marketplace.visualstudio.com/items?itemName=eol-scan.eol-scan).

## pre-commit and CI

See [docs/pre-commit.md](https://github.com/SrzStephen/eol-scan/blob/main/docs/pre-commit.md).

## License

MIT
