# Changelog

## 0.3.0

- **Behaviour change: extended support.** Releases that are past standard support but still inside paid extended support (EKS, RDS, Aurora, AKS and similar, where endoflife.date tracks `eoesFrom`) are now a separate `eoss` tier instead of red. `eol-scan --fail-on red` no longer fails on them; use `--fail-on eoss`. Set `tiers.eoss.enabled = false` to restore the old behaviour. Configure with `[tiers.eoss] severity` and `days` (pre-warning, default 90). Extended-support opt-outs (EKS `upgrade_policy`, RDS `engine_lifecycle_support`, AKS `support_plan`) keep an EOL release red. New SARIF rule `EOL004`, `eol.severity.eoss` and `eol.eossColor`.
- Infrastructure as code: Terraform and OpenTofu with `var.`, `local.`, `*.tfvars` and registry module inputs resolved; Terraform state (`*.tfstate`, and `--tfstate <file|->` in the CLI for `terraform show -json`); CloudFormation; Bicep and ARM; Ansible roles and playbooks; Helm, Kustomize and devcontainer features; CDK enums.
- GitLab CI: `include:`, `extends:`, `!reference`, `spec: inputs` and variables are merged, and each image is reported once. Remote includes are never fetched and produce a hint.
- GitHub runner images such as `ubuntu-24.04-arm` and `macos-14-xlarge` resolve to catalog cycles.
- More languages and tools: Gradle, Maven, Bazel, pnpm, Terraform, OpenTofu, Kotlin, Scala, Elixir, PowerShell, Perl, more JDK vendors, GitLab and GitLab Runner images.
- AI models: retired and deprecated OpenAI and Anthropic model ids in source code (`[ai] source_scan`, default true; turns off source scanning only) and config files (`.env`, LiteLLM, Spring AI, `.claude/settings.json`, which are always scanned). Source scanners skip files over 1 MB, `*.min.*` and `build/`. Unrecognised model-like ids appear only with `unrecognised = "hint"`.
- New default excludes: `**/.terraform/**`, `**/target/**`, `**/build/**`, `**/venv/**`, `**/.tox/**`, `**/bower_components/**`. New `respect_gitignore` (default false; reads root and nested `.gitignore` files only). Note that `**/build/**` also skips Dockerfiles, CI files and manifests under any `build/` directory (for example the Go project layout's `build/package` and `build/ci`). Default excludes cannot be switched off; to scan such a directory, scan it as its own root (`eol-scan . build`, or add `build/` as a separate workspace folder in VS Code), since excludes match paths relative to the scan root.
- Fixes: the CLI honours each target's config (cache TTL, API base URL, SARIF severities) when given several paths; the extension sends only user-set severities so `.eolrc.toml` tier severities apply; Helm templates are no longer scanned for images; the language server also watches `.env`, `*.tfvars`, `*.tfstate`, `include` globs and every file a detector read (such as GitLab includes).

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
