# Using eol-scan with prek, pre-commit and CI

eol-scan works with both [prek](https://github.com/j178/prek) and [pre-commit](https://pre-commit.com). prek is a faster drop-in replacement that reads the same `.pre-commit-config.yaml`, so one config serves both. The examples use `repo: local` with the published npm package, so there is no `rev` to track and nothing is cloned from this repository.

Requirements: Node >= 22.15 and network access to endoflife.date (see [section 7](#7-offline-ci) for offline use).

## 1. Quick start (report only, staged files)

Add this to `.pre-commit-config.yaml`. The hook reports findings for the staged version files and never blocks the commit.

```yaml
repos:
  - repo: local
    hooks:
      - id: eol-scan
        name: End-of-life scan
        language: node
        additional_dependencies: ['eol-scan@0.1.0']
        entry: eol-scan
        require_serial: true
```

Pin the version in `additional_dependencies` and bump it when you want a newer eol-scan. The tool is installed into the hook's own environment, so it does not need to be in your `package.json`.

Install the Git hook and try it:

```sh
# prek
prek install
prek run --all-files

# pre-commit
pip install pre-commit   # or: pipx install pre-commit
pre-commit install
pre-commit run --all-files
```

prek also accepts a native `prek.toml` instead of the YAML file:

```toml
[[repos]]
repo = "local"

[[repos.hooks]]
id = "eol-scan"
name = "End-of-life scan"
language = "node"
additional_dependencies = ["eol-scan@0.1.0"]
entry = "eol-scan"
require_serial = true
```

eol-scan skips any file it has no detector for, so the hook needs no `files:` filter to be correct. If you want to avoid starting Node on commits that touch no version files, add a `files:` regex that lists the ones you care about, for example `files: '(^|/)(package\.json|package-lock\.json|\.nvmrc|pyproject\.toml|Dockerfile[^/]*|go\.mod)$'`.

In staged-file mode the hook applies version-file precedence only among the staged files, so it can report a finding the editor suppresses (for example `package.json` `engines.node` when an unstaged `.nvmrc` in the same directory overrides it). The full-repository scan in section 3 matches the editor.

## 2. Blocking commits

Use `--fail-on` to make the hook exit non-zero when a finding reaches a given urgency.

```yaml
      - id: eol-scan
        # ...same fields as section 1...
        args: [--fail-on=eoss]
```

Urgency runs from most to least urgent: `red` (end of life reached), `eoss` (standard support ended, paid extended support remains), `yellow` (security support ends soon), `orange` (active support ended, security fixes only). `--fail-on=<level>` fails on that level and on every more urgent one, so `--fail-on=orange` fails on red, eoss, yellow and orange. `--fail-on=none` never fails; this is the default. Use `--fail-on=eoss` to gate on end of life including extended support: `--fail-on=red` no longer fails on releases that are only on paid extended support (EKS, RDS, AKS and similar), because those are now `eoss`.

The hook still sees only the staged files here, so version-file precedence applies only among them and a finding the editor suppresses (for example `engines.node` overridden by an unstaged `.nvmrc`) can fail the commit. Use the full-repository scan in section 3 to match the editor.

## 3. Scanning the whole repository on every commit

By default the hook only sees staged files. To scan everything on every commit, add these fields to the hook from section 1:

```yaml
        pass_filenames: false
        always_run: true
        args: [.]
```

## 4. Without the pre-commit framework

A plain Git hook, saved as `.git/hooks/pre-commit` and made executable:

```sh
#!/bin/sh
git diff --cached --name-only --diff-filter=ACMR -z | xargs -0 npx --yes eol-scan
```

husky (`.husky/pre-commit`):

```sh
git diff --cached --name-only --diff-filter=ACMR -z | xargs -0 npx --yes eol-scan
```

lefthook (`lefthook.yml`):

```yaml
pre-commit:
  commands:
    eol-scan:
      run: npx --yes eol-scan {staged_files}
```

## 5. CI

GitHub Actions, uploading SARIF to code scanning:

```yaml
name: eol-scan
on: [push, pull_request]
jobs:
  eol:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx eol-scan . --format sarif --output eol.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: eol.sarif
```

GitLab CI, failing on red findings and keeping the JSON report as an artifact:

```yaml
eol-scan:
  image: node:22
  script:
    - npx eol-scan . --fail-on=eoss --format json --output eol.json
  artifacts:
    when: always
    paths:
      - eol.json
```

## 6. Corporate networks

eol-scan uses the system trust store by default, so a corporate root CA installed on the machine works without extra setup. If it still cannot reach the API:

```sh
# Extra CA bundle (PEM file)
export SSL_CERT_FILE=/etc/ssl/corp-ca.pem
# Or a directory of CA certificates
export SSL_CERT_DIR=/etc/ssl/corp-certs
# Proxy settings
export HTTPS_PROXY=http://proxy.example.com:8080
export NO_PROXY=localhost,.internal.example.com
# Print TLS and certificate details when a request fails
eol-scan --debug-tls .
```

## 7. Offline CI

Point the cache at a directory you can persist between runs, warm it while online, then scan offline.

```sh
export EOL_SCAN_CACHE_DIR="$PWD/.eol-cache"

# Online job: fill the cache
npx eol-scan --refresh

# Cache $EOL_SCAN_CACHE_DIR with your CI's cache feature, then in the offline job:
npx eol-scan . --offline
```
