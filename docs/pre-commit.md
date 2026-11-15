# Using eol-scan with prek, pre-commit and CI

eol-scan works with both [prek](https://github.com/j178/prek) and [pre-commit](https://pre-commit.com). prek is a faster drop-in replacement that reads the same `.pre-commit-config.yaml`, so one config serves both. The examples use `repo: local` with an `eol-scan` binary on your `PATH`, so there is no `rev` to track and nothing is cloned from this repository.

Requirements: the `eol-scan` binary (a [release download](https://github.com/SrzStephen/eol-scan/releases/latest) or `cargo install --locked --git https://github.com/SrzStephen/eol-scan eol-cli`; see the [README](../README.md#install)) and network access to endoflife.date (see [section 7](#7-offline-ci) for offline use). Node is not needed.

## 1. Quick start (report only, staged files)

Add this to `.pre-commit-config.yaml`. The hook reports findings for the staged version files and never blocks the commit.

```yaml
repos:
  - repo: local
    hooks:
      - id: eol-scan
        name: End-of-life scan
        language: system
        entry: eol-scan
        require_serial: true
```

`language: system` runs the `eol-scan` already installed on the machine, so every developer (and CI job) that runs the hook needs it on their `PATH`. Upgrade it by installing a newer release.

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
language = "system"
entry = "eol-scan"
require_serial = true
```

eol-scan skips any file it has no detector for, so the hook needs no `files:` filter to be correct. If you want to avoid running the scanner on commits that touch no version files, add a `files:` regex that lists the ones you care about, for example `files: '(^|/)(package\.json|package-lock\.json|\.nvmrc|pyproject\.toml|Dockerfile[^/]*|go\.mod)$'`.

In staged-file mode the hook applies version-file precedence only among the staged files, so it can report a finding the editor suppresses (for example `package.json` `engines.node` when an unstaged `.nvmrc` in the same directory overrides it). The full-repository scan in section 3 matches the editor.

## 2. Blocking commits

Use `--fail-on` to make the hook exit non-zero when a finding reaches a given urgency.

```yaml
      - id: eol-scan
        # ...same fields as section 1...
        args: [--fail-on=red]
```

Urgency runs from most to least urgent: `red` (end of life reached), `yellow` (security support ends soon), `orange` (active support ended, security fixes only). `--fail-on=<level>` fails on that level and on every more urgent one, so `--fail-on=orange` fails on red, yellow and orange. `--fail-on=none` never fails; this is the default.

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
git diff --cached --name-only --diff-filter=ACMR -z | xargs -0 eol-scan
```

husky (`.husky/pre-commit`):

```sh
git diff --cached --name-only --diff-filter=ACMR -z | xargs -0 eol-scan
```

lefthook (`lefthook.yml`):

```yaml
pre-commit:
  commands:
    eol-scan:
      run: eol-scan {staged_files}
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
      - name: Install eol-scan
        run: |
          mkdir -p "$HOME/.local/bin"
          curl -fsSL -o "$HOME/.local/bin/eol-scan" \
            https://github.com/SrzStephen/eol-scan/releases/latest/download/eol-scan-x86_64-unknown-linux-gnu
          chmod +x "$HOME/.local/bin/eol-scan"
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - run: eol-scan . --format sarif --output eol.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: eol.sarif
```

GitLab CI, failing on red findings and keeping the JSON report as an artifact:

```yaml
eol-scan:
  image: debian:bookworm-slim
  before_script:
    - apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
    - curl -fsSL -o /usr/local/bin/eol-scan https://github.com/SrzStephen/eol-scan/releases/latest/download/eol-scan-x86_64-unknown-linux-gnu
    - chmod +x /usr/local/bin/eol-scan
  script:
    - eol-scan . --fail-on=red --format json --output eol.json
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
eol-scan --refresh

# Cache $EOL_SCAN_CACHE_DIR with your CI's cache feature, then in the offline job:
eol-scan . --offline
```
