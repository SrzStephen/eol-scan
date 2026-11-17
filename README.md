# eol-scan

Finds runtimes, tools and container images in your repository that are past end of life, or close to it, using data from [endoflife.date](https://endoflife.date). It ships as a CLI (`eol-scan`), whose table output groups repeated findings by product and cycle with their locations listed beneath, and as a VS Code extension that shows the same findings as diagnostics.

Findings fall into four tiers: red (end of life reached), eoss (standard support ended; you are on paid extended support, for example EKS, RDS and AKS), yellow (security support ends soon) and orange (active support ended, security fixes only).

## What it scans

- **Runtimes, packages and images:** version files, lockfiles and manifests for JavaScript, Python, Ruby, PHP, .NET and Java, Dockerfiles, Compose, Kubernetes, Helm and Kustomize, devcontainers, and tool wrappers (Gradle, Maven, Bazel, pnpm, Terraform, OpenTofu).
- **Infrastructure as code:** Terraform and OpenTofu (`*.tf`, `*.tf.json`, with `var.`, `local.` and `*.tfvars` resolved per directory, and well-known registry module inputs), Terraform state, CloudFormation and SAM, Bicep and ARM, and Ansible playbooks and roles. Covered resources include EKS, AKS, RDS, Aurora, ElastiCache, OpenSearch, MSK, Amazon MQ, DocumentDB, Neptune, Glue, Lambda and Azure web apps and database servers.
- **CI:** GitHub Actions (including runner images such as `ubuntu-24.04-arm`) and GitLab CI, where `include:`, `extends:`, `!reference` and variables are merged so each image is reported once. Remote GitLab includes are never fetched; they produce a hint.
- **AI models:** retired and deprecated OpenAI and Anthropic model ids in source code and config files.

### Extended support (eoss)

For products where endoflife.date tracks paid extended support, a release past standard support but still inside extended support is reported as `eoss` rather than red. The message names both dates. A pre-warning appears within `tiers.eoss.days` (default 90) of standard support ending.

Behaviour change: these releases used to be red. `--fail-on yellow` now includes eoss findings. `--fail-on red` therefore no longer fails on them; use `--fail-on eoss` (which also fails on red) to keep failing. Setting `tiers.eoss.enabled = false` restores the old behaviour, where they classify as red. Where the code opts out of extended support (`upgrade_policy { support_type = "STANDARD" }` on EKS, `engine_lifecycle_support = "open-source-rds-extended-support-disabled"` on RDS and Aurora, and an AKS cluster without `support_plan = "AKSLongTermSupport"`), an EOL release is red.

### Terraform state

State files (`*.tfstate`, `*.tfstate.backup`) in the scan are read automatically. To scan state or plan output from elsewhere, including stdin:

```sh
terraform show -json | eol-scan --tfstate -
eol-scan . --tfstate prod.tfstate --tfstate staging.tfstate
```

Only the attributes that identify a version (engine, version, runtime and the extended-support settings) are read, and no other state values appear in JSON or SARIF output. HCL and state findings for the same resource are both reported, since code and deployment can differ. Remote state (S3, azurerm, HCP Terraform) is not fetched.

### Ansible

YAML files are treated as Ansible when they live under `playbooks/`, `roles/*/tasks` or `handlers`, are named `site.yml` or `playbook*.yml`, or look like a playbook. Variables written as `{{ name }}` or `{{ name | default('x') }}` resolve from role `defaults/`, `group_vars/all`, play `vars:`, role `vars/` and task `vars:`. Modules covered include `amazon.aws.rds_instance`, `amazon.aws.rds_cluster`, `community.aws.eks_cluster`, `azure.azcollection.azure_rm_aks` and container modules.

### AI models

`ChatOpenAI(model="gpt-4-0613")` and `ChatAnthropic(model="claude-2.1")` are reported with the retirement date and recommended replacement. Deprecated models are orange, retired models are red. Matching is exact against the `claude` and `openai-api-models` catalogs.

- Source files (Python, notebooks, JS/TS, C#, Java, Kotlin, Go) are scanned only when they mention an AI SDK. Files over 1 MB, `*.min.*` files and `build/` paths are skipped.
- Config files are always scanned: `.env*`, LiteLLM `config.yaml`, Spring AI `application.yml`/`.properties`, `.claude/settings.json`, `.aider.conf.yml` and `promptfooconfig.yaml`.
- AWS CDK enums such as `Runtime.PYTHON_3_8` and `KubernetesVersion.V1_27` are detected in files that import `aws-cdk-lib` or `aws_cdk`.
- Model-like ids that are not in the catalog are reported only when `unrecognised = "hint"`.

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
exclude = []                  # added to the default excludes (see below)
respect_gitignore = false     # skip files matched by .gitignore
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

[tiers.eoss]                   # standard support ended, paid extended support remains
enabled = true                # false: these releases are reported as red instead
severity = "warning"
days = 90                     # pre-warning before standard support ends

[ai]
source_scan = true            # false: do not scan source code for model ids

[[ignore]]                    # all keys optional; at least one selector required
product = "python"
cycle = "3.9"
file = "services/legacy/**"
until = 2027-01-31
reason = "migration ticket OPS-123"
```

To ignore a single finding inline, put `eol-ignore` in a comment on the same line or the line above.

### Excludes and .gitignore

These globs are always excluded: `**/node_modules/**`, `**/.git/**`, `**/vendor/**`, `**/.venv/**`, `**/dist/**`, `**/.terraform/**`, `**/target/**`, `**/build/**`, `**/venv/**`, `**/.tox/**` and `**/bower_components/**`. `exclude` adds to them.

`**/build/**` also skips Dockerfiles, CI files and manifests under any `build/` directory, such as the Go project layout's `build/package` and `build/ci`. Default excludes cannot be switched off. Excludes match paths relative to the scan root, so to scan such a directory, pass it as its own root (`eol-scan . build`) or, in VS Code, add it as a separate workspace folder.

`respect_gitignore` defaults to `false` because Terraform state and `.env` files are often gitignored. When `true`, the `.gitignore` in the scan root and nested `.gitignore` files are applied; `.git/info/exclude` and global excludes are not read.

### AI source scanning

`[ai] source_scan = false` turns off scanning of source code for model ids only. AI config files (`.env`, LiteLLM, Spring AI, `.claude/settings.json`) and CDK enum detection stay on. Unrecognised model-like ids are reported only with `unrecognised = "hint"`.

### Multiple targets

When several paths are passed, each target uses its own `.eolrc.toml` for cache TTL, API base URL and SARIF severities.
