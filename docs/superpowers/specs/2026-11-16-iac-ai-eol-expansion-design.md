# eol-scan — IaC, extended support, languages/apps, GitLab, runner images and AI models

- **Date:** 2026-11-16
- **Status:** Design agreed in a grilling session; awaiting written-spec review
- **Builds on:** `2026-10-19-eol-scanner-design.md`, `2026-11-14-ux-polish-design.md`
- **Codebase:** TypeScript on `origin/main` (`df53123`). The Rust/WASM rewrite branch is not a target; detector
  knowledge goes in JSON tables so a later port copies data rather than logic.

## 1. Goal

Find more end-of-life and end-of-standard-support components, especially in AWS and Azure infrastructure,
and report "you are now paying for extended support" as its own tier.

### Success criteria

- A Terraform repo with `aws_eks_cluster` 1.33, an Aurora PostgreSQL 13 cluster and an AKS cluster on an
  unsupported version reports each one, with the right tier, whether the version is a literal, a `var.`
  with a default, a `*.tfvars` value or a `terraform-aws-modules/eks` input.
- `terraform show -json | eol-scan --tfstate -` reports the same resources from state.
- An Ansible role that creates an RDS instance from `defaults/main.yml` variables is reported.
- EKS 1.33 (standard support ended 2026-07-29, extended until 2027-07-29) is **eoss**, not red.
- A GitLab job that inherits `image:` through `extends:` or a cross-file `include:` with a variable from
  the root file is reported exactly once.
- `runs-on: ubuntu-24.04-arm` and `macos-14-xlarge` resolve to catalog cycles.
- `ChatOpenAI(model="gpt-4-0613")` and `ChatAnthropic(model="claude-2.1")` are reported with their retirement
  date and recommended replacement.

### Out of scope

- Remote state fetching (S3, azurerm, HCP Terraform); fetching remote GitLab includes.
- Bedrock and Azure AI Foundry / `azurerm_cognitive_deployment` (separate MR by the maintainer).
- Pulumi; CDK beyond the cases in 5.5.
- HuggingFace hub model lifecycle (no data source exists).
- LSP worker thread / incremental rescans.
- Shipping local EOL data that is missing from endoflife.date.

## 2. eoss tier ("extended support only / paying")

### 2.1 Data

endoflife.date exposes paid extended support only as `isEoes` / `eoesFrom` on a release. They are present
only when the product tracks them (`result.labels.eoes` is non-null). At the time of writing that is the
case for: `amazon-eks`, `amazon-rds-postgresql`, `amazon-rds-mysql`, `amazon-aurora-postgresql`,
`amazon-aurora-mysql`, `amazon-documentdb`, `amazon-elasticache-redis`, `amazon-opensearch`,
`amazon-elasticsearch`, `azure-kubernetes-service` (labelled "LTS Support") and `azure-database-for-mysql`.
Nothing is hard-coded to this list: any product with `eoesFrom` gets the behaviour.

`Release` gains `isEoes?: boolean; eoesFrom?: string | null`. Fields already present in the cached JSON;
no fetch change.

### 2.2 Classification (`classify.ts`)

Order, first match wins:

| Tier | Condition |
|---|---|
| red | `isEoes` or `eoesFrom <= today`; **or** EOL reached and the release has no `eoesFrom`; **or** EOL reached and the finding opted out of extended support (2.4); **or** EOL reached and `tiers.eoss.enabled = false` |
| eoss | EOL reached (`isEol` or `eolFrom <= today`) and `eoesFrom > today` |
| eoss (pre-warning) | `eolFrom` within `tiers.eoss.days` and the release has a future `eoesFrom` (and no opt-out) — "standard support ends in N days" |
| yellow | `eoesFrom` (when it applies) or `eolFrom` (otherwise) within `tiers.yellow.days` |
| orange | as today (eoas) |

`Classification` gains `tier: 'eoss'`, `kind: 'eoes'` for "extended support ends", and keeps `date`/`daysUntil`.
For eoss the message names both dates: "amazon-eks 1.33 standard support ended 2026-07-29; extended
(paid) support until 2027-07-29".

**Behaviour change:** releases with a future `eoesFrom` move from red to eoss. Disabling the tier
(`tiers.eoss.enabled = false`) restores the previous behaviour (they classify as red), unlike other tiers
where disabled means "ok". This is called out in CHANGELOG/README.

### 2.3 Config

```toml
[tiers.eoss]
enabled = true
severity = "warning"   # error | warning | information | hint
days = 90              # pre-warning before standard support ends
```

Rank for sorting and `--fail-on`: red (4) > eoss (3) > yellow (2) > orange (1). `--fail-on` gains `eoss`;
its default stays `none`.

### 2.4 Opt-out of extended support

A Finding may carry `extendedSupport?: 'enrolled' | 'declined'` and `extendedSupportReason?: string`.
When `declined`, an EOL release is red even if `eoesFrom` is in the future. Detected from:

| Resource | Attribute | Default when absent |
|---|---|---|
| `aws_eks_cluster` | `upgrade_policy { support_type = "STANDARD" }` → declined | enrolled |
| `aws_db_instance`, `aws_rds_cluster` | `engine_lifecycle_support = "open-source-rds-extended-support-disabled"` → declined | enrolled |
| `azurerm_kubernetes_cluster` | `support_plan = "AKSLongTermSupport"` → enrolled | **declined** |
| Bicep/ARM `managedClusters` (incl. inline `agentPoolProfiles`) | `properties.supportPlan` | declined |
| `azurerm_kubernetes_cluster_node_pool`, ARM `managedClusters/agentPools` | none visible (the plan lives on the cluster) | declined |
| Ansible `azure.azcollection.azure_rm_aks` | `support_plan = "AKSLongTermSupport"` → enrolled (if the module exposes it) | declined |
| tfstate | same attributes as HCL | same defaults |

The finding message names the attribute ("extended support declined via upgrade_policy.support_type").

### 2.5 Every surface that learns the tier

Core: `types.ts` (`Tier`, `TierConfig`, `Classification`), `classify.ts`, `messages.ts` (and import defaults
instead of duplicating them), `config/defaults.ts`, `config/load.ts`, `schema/eolrc.schema.json`,
`protocol.ts` (`DisplaySettings.severity`), `engine/scan.ts` (`InventoryItem.kind`).
CLI: `format/table.ts` (`TIER_RANK`, group, summary), `format/sarif.ts` (new rule id `EOL004`, sort),
`run.ts` (`--fail-on`, SARIF severities). LSP: `diagnostics.ts` (`CODES`), `workspace.ts` (`severitiesFor`).
VS Code: `package.json` (`eol.eossColor`, `eol.severity.eoss`), `client.ts`, `inventory-store.ts`,
`statusbar.ts`, `extension.ts`, `tree.ts`, `decorations.ts`, new `media/dot-eoss.svg` (purple).

## 3. Terraform / HCL

### 3.1 Parser (`detectors/util/hcl.ts`)

Replace the line scanner with a small HCL tokenizer and block parser that returns a tree of
`{ type, labels[], attrs: Map<name, Expr>, blocks[] }` with source ranges. It handles:

- Nested blocks at any depth; one-line blocks; `/* */`, `#`, `//` comments; heredocs (`<<EOF`, `<<-EOF`);
  quoted strings with escapes and `${}` / `%{}`.
- Expressions kept as source text plus a parsed form for: string literals, numbers, bools,
  `var.NAME`, `local.NAME`, simple templates whose only interpolation is one of those, and tuples of these.
  Anything else (function calls, conditionals, for-expressions) is "unresolvable" and skipped.
- `*.tf.json` mapped onto the same tree.

No external dependency; must stay small enough to bundle into the VS Code extension.

### 3.2 Resolution (per module directory)

Within one directory (a Terraform module): `variable` blocks' `default`, then `terraform.tfvars`,
`*.auto.tfvars` (lexical order), and `.tfvars.json` equivalents override them; `locals` blocks resolve against
those, iterating until no change (max 10 passes; cycles are left unresolved). Finding ranges point at the
place the version is written (the default/tfvars value) and `anchor` points at the resource attribute;
the context shows the chain (`aws_eks_cluster.main version = var.k8s_version (terraform.tfvars)`).

Module calls: for `module "x" { source = ... }` with a well-known registry source, a table maps inputs to
products (3.3). Local modules (`source = "./modules/eks"`) pass literal inputs into the child directory's
variables for that call.

The detector becomes directory-scoped: it runs on each `*.tf` / `*.tf.json` file but reads siblings through
`ctx.readFile`; a per-scan memo prevents re-parsing a directory.

### 3.3 Resource table (`src/iac/resources.json`)

One JSON table shared by HCL, tfstate, Ansible, CloudFormation and Bicep/ARM. Each entry: resource type
(per format), version attribute path, optional discriminator attribute (`engine`, `engine_type`,
version prefix), product (or a discriminator→product map), version normaliser, and opt-out rule (2.4).

| Product | Terraform | Normaliser |
|---|---|---|
| amazon-eks | `aws_eks_cluster.version`, `aws_eks_node_group.version` | as is |
| amazon-rds-postgresql / -mysql / -mariadb | `aws_db_instance` `engine` = postgres/mysql/mariadb + `engine_version` | PG: major; MySQL: try `x.y.z` then `x.y`; MariaDB: `x.y` |
| amazon-aurora-postgresql / -mysql | `aws_rds_cluster`, `aws_rds_global_cluster` `engine` = aurora-postgresql/aurora-mysql + `engine_version` | PG: major; MySQL: `8.0.mysql_aurora.3.05.2` → `3`, `5.7.mysql_aurora.2.x` → `2`, `8.4.*` → `8.4` |
| amazon-documentdb | `aws_docdb_cluster.engine_version` | `x.y` |
| amazon-neptune | `aws_neptune_cluster.engine_version` | as is |
| amazon-elasticache-redis | `aws_elasticache_cluster`, `aws_elasticache_replication_group` with `engine` redis (or absent for repl. group) + `engine_version` | major |
| amazon-opensearch / amazon-elasticsearch | `aws_opensearch_domain.engine_version` (prefix picks product), `aws_elasticsearch_domain.elasticsearch_version` | strip prefix, `x.y` |
| amazon-mq-activemq / -rabbitmq | `aws_mq_broker` `engine_type` + `engine_version` | `x.y` |
| amazon-msk | `aws_msk_cluster.kafka_version` | `x.y` |
| amazon-glue | `aws_glue_job.glue_version` | as is |
| aws-lambda | `aws_lambda_function.runtime`, `aws_lambda_layer_version.compatible_runtimes[]` | as is |
| azure-kubernetes-service | `azurerm_kubernetes_cluster.kubernetes_version`, `azurerm_kubernetes_cluster_node_pool.orchestrator_version` | `x.y` |
| azure-database-for-postgresql | `azurerm_postgresql_flexible_server.version`, `azurerm_postgresql_server.version` | major |
| azure-database-for-mysql | `azurerm_mysql_flexible_server.version` | `x.y` |
| python / nodejs / dotnet / php / microsoft-build-of-openjdk | `azurerm_{linux,windows}_{web,function}_app` `site_config.application_stack.{python,node,dotnet,php,java}_version` | strip `~`, `-lts`, `v` |
| language + amazon-linux | `aws_elastic_beanstalk_environment.solution_stack_name` ("64bit Amazon Linux 2023 v4.3.0 running Python 3.11") | parse language/version and AL generation |

Well-known module inputs (by registry source prefix): `terraform-aws-modules/eks/aws`
(`cluster_version`, `kubernetes_version`), `terraform-aws-modules/rds/aws` and `rds-aurora/aws`
(`engine` + `engine_version`), `terraform-aws-modules/lambda/aws` (`runtime`),
`Azure/aks/azurerm` (`kubernetes_version`), `Azure/avm-res-containerservice-managedcluster/azurerm`
(`kubernetes_version`).

Existing `required_version` → `terraform` is kept; OpenTofu repos (`.opentofu-version`, or a `*.tofu`
file present) map `required_version` to `opentofu`.

### 3.4 Terraform state (`detectors/tfstate.ts`)

- Auto-detected: `**/*.tfstate`, `**/*.tfstate.backup` are added to the collected globs.
- `--tfstate <file|->` (CLI, repeatable): a state file, or `terraform show -json` output of state or plan
  (`values.root_module` / `planned_values`, recursing `child_modules`). `-` reads stdin.
- Each resource instance runs through the same table using `attributes` (state v4) or `values` (show JSON).
- Range: the line of the `"type"`/`"address"` key in the file (zero range for stdin); context is the
  resource address (`module.eks.aws_eks_cluster.this[0]`).
- HCL and state findings for the same resource are not deduplicated (they can differ: code vs deployed).
- State files can contain secrets: only the attributes in the resource table are read, and JSON/SARIF output
  never includes any other attribute values.

## 4. Ansible (`detectors/ansible.ts`)

### 4.1 Discovery

A YAML file is Ansible when either:
- Its path matches `**/playbooks/**/*.y?(a)ml`, `**/roles/*/{tasks,handlers}/**/*.y?(a)ml`, `**/site.y?(a)ml`,
  `**/playbook*.y?(a)ml`; or
- Its top level is a list of maps where some item has `hosts` and one of `tasks|roles|pre_tasks|post_tasks`,
  or some item's keys include a module name of the form `ns.collection.module`.

Content sniffing runs on YAML files already collected by other detectors and on `**/*.y?(a)ml` under
directories containing `ansible.cfg`, to keep the walk bounded.

### 4.2 Variable resolution

`{{ name }}` and `{{ name | default('x') }}` only. Sources, low to high: the role's `defaults/main.yml`,
`group_vars/all(.yml|/*.yml)`, the play's `vars:`, the role's `vars/main.yml`, the task's `vars:`.

### 4.3 What is extracted

| Module (FQCN and short name) | Parameters → product |
|---|---|
| `amazon.aws.rds_instance` | `engine` + `engine_version` → RDS table |
| `amazon.aws.rds_cluster` | `engine` + `engine_version` → Aurora table |
| `community.aws.eks_cluster` | `version` → amazon-eks |
| `community.aws.elasticache` | `engine` + `cache_engine_version` |
| `community.aws.opensearch` | `version` (prefixed) |
| `community.aws.mq_broker` | `engine_type` + `engine_version` |
| `community.aws.msk_cluster` | `version` |
| `community.aws.glue_job` | `glue_version` |
| `amazon.aws.lambda` | `runtime` |
| `azure.azcollection.azure_rm_aks` | `kubernetes_version` |
| `azure.azcollection.azure_rm_postgresqlflexibleserver` / `azure_rm_mysqlflexibleserver` | `version` |
| `azure.azcollection.azure_rm_webapp` | `frameworks[].name/version` |
| `community.docker.docker_container`, `containers.podman.podman_container`, `docker_image` | `image` / `name` → image ref |
| `kubernetes.core.k8s` (inline `definition`) | container images |

Module names are checked against current collection docs during implementation; the table is in
`resources.json` alongside 3.3.

The Ansible version itself: `ansible`/`ansible-core` pins in `requirements*.txt` already resolve through pypi
purls; add `meta/runtime.yml` `requires_ansible` (range → lower bound) and `collections/requirements.yml`
is ignored (collections have no catalog entries).

## 5. Other IaC formats

### 5.1 CloudFormation (extend `serverless-sam.ts` → `cloudformation.ts`)

JSON and YAML templates (`AWSTemplateFormatVersion` or `Resources` with `AWS::` types). Resources:
`AWS::EKS::Cluster.Version`, `AWS::RDS::DBInstance` / `DBCluster` (`Engine`, `EngineVersion`,
`EngineLifecycleSupport`), `AWS::ElastiCache::*`, `AWS::OpenSearchService::Domain.EngineVersion`,
`AWS::AmazonMQ::Broker`, `AWS::MSK::Cluster.KafkaVersion`, `AWS::DocDB::DBCluster`, `AWS::Neptune::DBCluster`,
`AWS::Glue::Job.GlueVersion`, `AWS::Lambda::LayerVersion.CompatibleRuntimes`. `Parameters.*.Default` is used for
`!Ref` values; other intrinsics are skipped. YAML short-form tags (`!Ref`, `!Sub`) must parse without error.

### 5.2 Bicep and ARM (`detectors/bicep-arm.ts`)

ARM JSON (`$schema` containing `deploymentTemplate`) and Bicep (`*.bicep`, `resource x 'Type@api' = {}` with a
small brace/property parser; `param x string = 'default'` resolved). Resources:
`Microsoft.ContainerService/managedClusters` (`kubernetesVersion`, `supportPlan`), `.../agentPools`
(`orchestratorVersion`), `Microsoft.DBforPostgreSQL/flexibleServers.version`,
`Microsoft.DBforMySQL/flexibleServers.version`, `Microsoft.Web/sites` (`siteConfig.linuxFxVersion`
"PYTHON|3.11", `netFrameworkVersion`, `nodeVersion`, `javaVersion`, `phpVersion`). Bicep parameter files
(`*.bicepparam`, `parameters.json`) override defaults.

### 5.3 Kubernetes / Helm / Kustomize

- Exclude `**/templates/**` under a directory containing `Chart.yaml` from yaml-images; skip image strings
  containing `{{`.
- `Chart.yaml` `dependencies[]` (`name`, `version`) and `kustomization.yaml` `helmCharts[]` /
  `images[]` → products by name where the catalog has them (cert-manager, ingress-nginx, argo-cd, …), via a
  `helm` section in `aliases.json`.
- Kustomize `images[].newName/newTag` → image refs.

### 5.4 Devcontainer

`features` entries (`ghcr.io/devcontainers/features/node:1` with `{ "version": "18" }`) → runtime product
by feature name.

### 5.5 CDK

`package.json` / `requirements.txt` `aws-cdk-lib` → `amazon-cdk` (major). Source literals
`Runtime.PYTHON_3_8`, `lambda.Runtime.NODEJS_16_X`, `KubernetesVersion.V1_27`,
`PostgresEngineVersion.VER_12` in files that import `aws-cdk-lib`/`aws_cdk`, using the source-scan
machinery of section 9.

## 6. Languages and apps

### 6.1 Package → product mapping

`catalog.ts` already derives package mappings from purl identifiers, with `aliases.json` as a fallback.
Work here: audit that every purl type the catalog uses (npm, pypi, gem, composer, maven, nuget, golang,
docker, github) is mapped to an `Ecosystem`; add `docker` purl → image name; add a test that every
existing `aliases.json` entry resolves to the same product as before, so override precedence cannot regress.

### 6.2 New version sources

| Source | Product |
|---|---|
| `.tool-versions` / mise: add `kotlin, scala, elixir, erlang, perl, powershell, lua, julia, ghc, gleam, gradle, maven, bazel, pnpm, yarn, terraform, opentofu, ansible` to the runtime aliases | the matching products |
| `gradle/wrapper/gradle-wrapper.properties` `distributionUrl` | gradle |
| `.mvn/wrapper/maven-wrapper.properties` `distributionUrl` | apache-maven |
| `.bazelversion` | bazel |
| `package.json` `packageManager` (`pnpm@8.15.0`) | pnpm / yarn |
| `.terraform-version`, `.opentofu-version` | terraform / opentofu |
| Gradle `kotlin("jvm") version "x"` / `org.jetbrains.kotlin.jvm` plugin | kotlin |
| `build.sbt` `scalaVersion := "x"`, `.scalafmt.conf` ignored | scala |
| `mix.exs` `elixir: "~> 1.14"` | elixir (lower bound) |
| `*.ps1`/`*.psm1` `#Requires -Version x`, `*.psd1` `PowerShellVersion` | powershell |
| `cpanfile` `requires 'perl', 'x'` | perl |

### 6.3 Images and vendors

- `javaVendors` and docker aliases: liberica (`bellsoft/liberica-*`), sapmachine, semeru (`ibm-semeru-runtimes`),
  microsoft (`mcr.microsoft.com/openjdk/jdk`), oracle (`container-registry.oracle.com/java/*`), graalvm
  (`ghcr.io/graalvm/*`), dragonwell → their products. `setup-java` distributions likewise.
- Docker: `gitlab/gitlab-ce|ee` (tag `19.5.5-ee.0` → `19.5`) → gitlab; `gitlab/gitlab-runner`
  (`alpine-v17.3.0` / `v17.3.0`) → gitlab-runner; `amazonlinux` → amazon-linux.

## 7. GitLab CI

### 7.1 Pipeline model

Build one merged pipeline per root `.gitlab-ci.yml` before extracting images:

1. Load the root and all `include:` files recursively (string, list, `local:`, `local` with `*` / `**`
   wildcards resolved against the repo root). Includes resolving outside the scan root are refused (scan warning).
2. `project:`, `remote:`, `template:`, `component:` and bare URLs: a hint finding
   ("unresolved include …; images defined there are not scanned"), no network.
3. `spec: inputs` header documents: `default:` values substitute `$[[ inputs.NAME ]]` in the
   included file; `with: inputs:` on the include overrides defaults.
4. Merge top-level keys across files the way GitLab does: later definitions of the same job override
   earlier ones; `variables:` and `default:` merge across files.
5. Resolve `!reference [job, key, ...]` (custom YAML tag) and `extends:` (string or list, multi-level,
   deep-merge of maps, arrays replaced, cycle-guarded, depth 11 like GitLab).
6. Variables: job variables over global; expand repeatedly until no change (max 10).

### 7.2 Reporting and dedupe

- Each image/service is reported once at the source location where it is written; the context lists the
  jobs using it ("used by build, test via extends .base").
- Files reachable through an `include:` from a root are not also scanned standalone; files under
  `.gitlab/ci/**` that no root includes are still scanned on their own.
- `.gitlab-ci.yml` files are excluded from `yaml-images`.
- Engine-level dedupe: identical (`file`, `range`, `product`, `version`) findings are collapsed in
  `engine/scan.ts`, so item ids are unique.
- Parse errors in included files become scan warnings.

## 8. GitHub runner images

Normalise `runs-on` labels before lookup: `-arm` → `-arm64`; `macos-N-xlarge` → `macos-N-arm64`;
`macos-N-large`, `macos-N-intel` → `macos-N`; `ubuntu-slim` accepted (regex no longer requires a digit for
it). `*-latest` labels are skipped. Labels with no catalog cycle (e.g. `windows-2019`) go through the
normal unknown path. A draft upstream PR to endoflife.date for `windows-2019` is written to
`docs/upstream/endoflife-date-windows-2019.md` and not submitted.

## 9. AI model detection

### 9.1 Products and matching

`claude` and `openai-api-models` (catalog tag `llm`). For products tagged `llm` the matcher is
exact-only: cycle `name`, OpenAI `custom.aliases` (comma-separated, trimmed), and Claude dated ↔ undated
forms (`claude-sonnet-4-5-20250929` ↔ `claude-sonnet-4-5`). No prefix fallback. eoas = deprecation
announced (orange); eol = retired (red). Messages add `custom.recommendedReplacement` when it is a single
model id ("Replace with claude-sonnet-5-5").

### 9.2 Source scanning (`detectors/ai-models.ts`)

- Files: `**/*.{py,ipynb,ts,tsx,js,jsx,mjs,cjs,cs,java,kt,go}` excluding `dist`, `build`, `*.min.*`, files
  over 1 MB. Prefilter: the file contains one of `langchain`, `huggingface_hub`, `openai`, `anthropic`,
  `litellm`, `llama_index`, `llamaindex`, `@ai-sdk`, `pydantic_ai`, `semantic_kernel`, `SemanticKernel`,
  `spring-ai`, `crewai`, `autogen`, `dspy`.
- Extract string literals (single, double, backtick without `${`; Python triple quotes excluded), strip
  provider prefixes `openai:`, `openai/`, `anthropic:`, `anthropic/`, `azure/` (LiteLLM-style), and match
  against the `llm` catalog index.
- Literals that look like model ids (`^(gpt-|o\d|claude-|chatgpt-|text-(davinci|curie|babbage|ada|embedding|moderation)|davinci|babbage|whisper|tts-|dall-e)`)
  but are not in the catalog produce an "unrecognised model" item, governed by `unrecognised`.
- `.ipynb`: scan code cells' source.

### 9.3 Config files

`.env*` (`*_MODEL=`, `MODEL_NAME=`), LiteLLM `config.yaml` `model_list[].litellm_params.model`,
Spring AI `application.{yml,properties}` `spring.ai.{openai,anthropic}.chat.options.model`,
`.claude/settings.json` `model`, `.aider.conf.yml` `model`, `promptfooconfig.yaml` `providers`.

### 9.4 Config

```toml
[ai]
source_scan = true
```

New `Ecosystem` value `model`; new `Source` value `code`.

## 10. Fixes from code review

1. VS Code sends only user-set severities (`cfg.inspect()`), so `.eolrc.toml` tier severities apply.
2. Aurora engines (section 3.3).
3. Helm templates (5.3).
4. Multi-target CLI uses each target's config for TTL, API base URL and SARIF severities.
5. Orange wording: "active support ended" everywhere (status bar, extension).
6. LSP watches `config.include` globs, `.env`, GitLab include targets, `*.tfvars`, `*.tfstate`.
7. `DEFAULT_EXCLUDES` adds `**/.terraform/**`, `**/target/**`, `**/build/**`, `**/venv/**`, `**/.tox/**`,
   `**/bower_components/**`; new `respect_gitignore` (default `false`, because state files are often ignored).
8. Cache inline-ignore line arrays per file; `messages.ts` imports defaults.
9. `scan.ts` `readText` refuses paths that resolve outside the root.

## 11. Testing

Test-first per task. `test/fixtures/catalog.json` gains a trimmed real snapshot of: amazon-eks,
amazon-rds-postgresql/mysql/mariadb, amazon-aurora-postgresql/mysql, amazon-documentdb,
amazon-elasticache-redis, amazon-opensearch, amazon-elasticsearch, amazon-mq-*, amazon-msk, amazon-glue,
azure-kubernetes-service, azure-database-for-postgresql/mysql, amazon-linux, claude, openai-api-models,
github-actions-runner-images, gitlab, gitlab-runner, gradle, apache-maven, bazel, pnpm, kotlin, scala,
elixir, powershell, perl, opentofu, amazon-cdk. `detectors/products.ts` is extended for every new id. Each
detector has an `examples` entry so `examples.test.ts` covers the globs.

## 12. Release

Minor version bump of `eol-scan` (CLI) and the extension; CHANGELOG "Behaviour change: extended support"
entry; README sections for IaC, tfstate, AI models, eoss config.
