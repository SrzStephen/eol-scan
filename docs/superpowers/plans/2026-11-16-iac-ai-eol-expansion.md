# IaC, Extended Support, Languages/Apps, GitLab, Runners and AI Models — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the eoss tier, HCL/tfstate/Ansible/CloudFormation/Bicep scanning for AWS and Azure services, more language/app sources, correct GitLab pipeline resolution, runner label normalisation and AI model detection, plus the review fixes.

**Architecture:** One shared resource table (`packages/core/src/iac/resources.json`) drives every IaC format; each format only turns its file into `(resourceType, attributes, ranges)` records. The eoss tier is added end-to-end before any detector uses it. Source scanning (AI, CDK) shares one literal extractor with an import prefilter.

**Tech Stack:** TypeScript, vitest, `yaml`, `smol-toml`, commander, VS Code extension API. No new runtime dependencies unless a task says so.

**Spec:** `docs/superpowers/specs/2026-11-16-iac-ai-eol-expansion-design.md`

**Deviations from the grilling decisions, found while reading the code:**
- Purl-derived package mapping already exists (`catalog.ts:50-60`); Task 13 audits and extends it rather than building it.
- `.tool-versions` and mise detectors exist; Task 14 extends their tool aliases.
- `collections/requirements.yml` is not scanned: Ansible collections have no catalog entries.

## Global Constraints

- Each task: failing test first, then implementation, then `npx vitest run` and `npm run typecheck` pass before commit.
- Every new catalog product id is added to `packages/core/src/detectors/products.ts`.
- Every new detector has `examples` covering each glob (`examples.test.ts`).
- tfstate: only attributes named in `resources.json` are read; no other state values reach any output.
- No network access in detectors.
- Conventional commit messages, one commit per task (or per step where noted).

## Review Focus

- eoss disabled → red, not ok (spec 2.2). Opt-out (`declined`) → red at `eolFrom`.
- `--fail-on red` behaviour change is documented; `--fail-on eoss` fails on eoss and red only.
- Aurora MySQL `8.0.mysql_aurora.3.05.2` → cycle `3`, not `8.0`.
- HCL tokenizer: braces in heredocs/strings/block comments don't change depth.
- GitLab: each image reported once; ids unique; includes outside root refused.
- AI matcher never prefix-matches (`gpt-4-turbo` ≠ `gpt-4`).
- `windows-2019` is unknown, not silently dropped; `*-latest` dropped.

---

### Task 1: eoss in core types, classification, config and messages

**Files:** `packages/core/src/{types.ts,classify.ts,messages.ts,config/defaults.ts,config/load.ts,protocol.ts,engine/scan.ts}`, `schema/eolrc.schema.json`, `packages/core/src/detectors/types.ts` (Finding `extendedSupport`, `extendedSupportReason`). Tests: `test/{classify,messages,config}.test.ts`.

- [ ] **Step 1: Failing tests** in `classify.test.ts`: EKS-like release (`isEol: true, eolFrom: 2026-07-29, eoesFrom: 2027-07-29`) → `{tier:'eoss', kind:'eol', date:'2026-07-29'}`; past `eoesFrom` → red `kind:'eoes'`; no `eoesFrom` → red (unchanged); `extendedSupport:'declined'` → red; eoss disabled → red; `eolFrom` within 90 days and future `eoesFrom` → eoss pre-warning with `daysUntil`; `eoesFrom` within `yellow.days` while eoss → still eoss (higher rank). `config.test.ts`: `[tiers.eoss]` parses, defaults `{enabled:true, severity:'warning', days:90}`, schema rejects unknown keys. `messages.test.ts`: eoss text names both dates; declined text names the reason.
- [ ] **Step 2:** Run the three test files — FAIL.
- [ ] **Step 3: Implement.** `classify(release, today, tiers, opts?: {extendedSupport?})`. `messages.ts` imports `DEFAULT_CONFIG.tiers`. Thread `extendedSupport` from Finding through `engine/scan.ts`.
- [ ] **Step 4:** Run core tests — PASS.
- [ ] **Step 5: Commit** `feat(core): eoss tier for paid extended support`.

### Task 2: eoss in CLI (table, SARIF, JSON, --fail-on)

**Files:** `packages/cli/src/{format/table.ts,format/sarif.ts,run.ts}`. Tests: `table.test.ts`, `sarif.test.ts`, `run.test.ts`.

- [ ] **Step 1: Failing tests:** table shows an "Extended support only" group between red and yellow; SARIF rule `EOL004` with configured level; `--fail-on eoss` exits 1 for eoss and red, 0 for yellow; `--fail-on red` exits 0 for eoss.
- [ ] **Step 2:** FAIL. **Step 3:** `TIER_RANK = {orange:1, yellow:2, eoss:3, red:4}`; choices add `eoss`. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(cli): report eoss tier and --fail-on eoss`.

### Task 3: eoss in LSP and VS Code; severity config fix

**Files:** `packages/cli/src/lsp/{diagnostics.ts,workspace.ts}`, `packages/vscode/{package.json,src/client.ts,src/inventory-store.ts,src/statusbar.ts,src/extension.ts,src/tree.ts,src/decorations.ts}`, new `packages/vscode/media/dot-eoss.svg`. Tests: LSP diagnostics, vscode statusbar/tree/decorations tests.

- [ ] **Step 1: Failing tests:** diagnostics code for eoss with `warning` default; status bar counts eoss; tree group "Extended support only"; `client.ts` sends only severities the user set (mock `inspect()` returning only `globalValue` for red → payload contains red only).
- [ ] **Step 2:** FAIL. **Step 3:** Implement; `eol.eossColor` (purple: `#8250df` light / `#a371f7` dark); orange wording "active support ended" in `statusbar.ts` and `extension.ts`. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(vscode,lsp): eoss tier; honour .eolrc.toml severities`.

### Task 4: Catalog fixture snapshot

**Files:** `packages/core/test/fixtures/catalog.json`, `packages/core/src/detectors/products.ts`, a script `scripts/fixture-products.mjs` (dev-only, fetches named products from the API and trims releases to ≤6 each).

- [ ] **Step 1:** Write the script; run it for the product list in spec section 11; commit fixture with `generated_at`.
- [ ] **Step 2:** Run all tests — existing tests still PASS (fixture only grows).
- [ ] **Step 3: Commit** `test: catalog fixture for IaC, AI and app products`.

### Task 5: Shared IaC resource table

**Files:** new `packages/core/src/iac/{resources.json,resources.ts}`. Test: `test/iac/resources.test.ts`.

**Interfaces:**
- Produces: `matchResource(format: 'terraform'|'cloudformation'|'arm'|'ansible', type: string, get: (path: string) => Value | undefined): IacHit[]` where `IacHit = { product: string; version: string; raw: Value; attrPath: string; extendedSupport?: 'enrolled'|'declined'; extendedSupportReason?: string }` and `Value = { text: string; range?: Range; via?: string }`.

- [ ] **Step 1: Failing tests** per row of spec 3.3 (Terraform form), including normalisers: Aurora MySQL `8.0.mysql_aurora.3.05.2`→`3`, `8.4.mysql_aurora.x`→`8.4`; OpenSearch `Elasticsearch_7.10`→ amazon-elasticsearch `7.10`; ElastiCache `7.1`→`7`; MySQL `8.0.35` stays `8.0.35` (catalog has minor cycles; matcher falls back to `8.0`); App Service `node_version = "18-lts"`→ nodejs `18`; Beanstalk stack string → two hits (python 3.11, amazon-linux 2023); opt-outs from spec 2.4 including AKS default `declined`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement the table and evaluator. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(core): shared IaC resource-to-product table`.

### Task 6: HCL tokenizer and block parser

**Files:** new `packages/core/src/detectors/util/hcl.ts`. Test: `test/detectors/hcl.test.ts`.

**Interfaces:** `parseHcl(text): HclBody` with `HclBody = { attrs: Map<string, HclExpr>; blocks: HclBlock[] }`, `HclBlock = { type; labels: string[]; body: HclBody; range }`, `HclExpr = { kind: 'string'|'number'|'bool'|'ref'|'template'|'tuple'|'other'; value?; parts?; range; text }`. `parseHclJson(text): HclBody`.

- [ ] **Step 1: Failing tests:** nested blocks; one-line block; heredoc with `{`; block comment with `}`; `"${var.x}"` → template with one ref part; `"a-${var.x}"` → template; `var.x` bare → ref; `[ "a", var.b ]` tuple; function call → other; `.tf.json` resource → same tree.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(core): HCL tokenizer and block parser`.

### Task 7: Terraform detector rewrite with resolution and modules

**Files:** rewrite `packages/core/src/detectors/terraform.ts`; new `packages/core/src/iac/tf-resolve.ts`. Tests: `test/detectors/iac.test.ts` (extend), new `test/detectors/terraform-resolve.test.ts`.

- [ ] **Step 1: Failing tests:** existing iac tests unchanged; nested `site_config.application_stack.python_version`; `version = var.k8s` with default; overridden by `terraform.tfvars`, then `z.auto.tfvars` over `a.auto.tfvars`; `local.v = var.x`; `module "eks" { source = "terraform-aws-modules/eks/aws" cluster_version = "1.29" }`; local module `./modules/db` receives `engine_version`; `.tf.json`; `required_version` → opentofu when `.opentofu-version` exists; range on tfvars value with anchor on resource attr; unresolvable expression → no finding; each directory parsed once (spy on `readFile`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(core): terraform detector with variables, tfvars, locals and modules`.

### Task 8: Terraform state and plan JSON

**Files:** new `packages/core/src/detectors/tfstate.ts`; `packages/core/src/engine/scan.ts` (extra inputs); `packages/cli/src/run.ts` (`--tfstate`, repeatable, `-` = stdin). Tests: `test/detectors/tfstate.test.ts`, `packages/cli/test/run.test.ts`.

- [ ] **Step 1: Failing tests:** v4 state with `module.eks.aws_eks_cluster.this[0]` → amazon-eks with context = address; `terraform show -json` state (`values.root_module.child_modules`) and plan (`planned_values`); opt-out attributes honoured; a state containing `password` attributes → JSON output contains no `password` value (snapshot of serialized result); stdin via `--tfstate -`; `*.tfstate.backup` detected.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat: scan terraform state and plan JSON`.

### Task 9: Ansible

**Files:** new `packages/core/src/detectors/ansible.ts`, `packages/core/src/iac/ansible-vars.ts`; `resources.json` ansible rows. Test: `test/detectors/ansible.test.ts`.

- [ ] **Step 1:** Verify module names/params against current amazon.aws, community.aws, azure.azcollection docs; record in `resources.json`.
- [ ] **Step 2: Failing tests:** path-convention task file; content-sniffed playbook outside conventions under a dir with `ansible.cfg`; non-Ansible YAML ignored; `{{ pg_version }}` from `defaults/main.yml`, overridden by `vars/main.yml`; `| default('13')`; short module names; docker_container image; `meta/runtime.yml` `requires_ansible: ">=2.14"` → ansible-core 2.14.
- [ ] **Step 3–5:** FAIL → implement → PASS. **Commit** `feat(core): ansible detector`.

### Task 10: CloudFormation

**Files:** rename/extend `serverless-sam.ts` → keep Serverless/SAM behaviour, add `cloudformation.ts` for resources. Test: extend `iac.test.ts`.

- [ ] **Step 1: Failing tests:** YAML with `!Ref`/`!Sub` parses; `AWS::EKS::Cluster` Version; `AWS::RDS::DBCluster` aurora-postgresql with `EngineLifecycleSupport` disabled → declined; `!Ref PgVersion` with `Parameters.PgVersion.Default`; JSON template; Lambda `CompatibleRuntimes`.
- [ ] **Step 2–4.** **Commit** `feat(core): cloudformation resources`.

### Task 11: Bicep and ARM

**Files:** new `packages/core/src/detectors/bicep-arm.ts`, `packages/core/src/detectors/util/bicep.ts`. Test: `test/detectors/bicep-arm.test.ts`.

- [ ] **Step 1: Failing tests:** ARM managedClusters `kubernetesVersion` + `supportPlan`; Bicep `resource aks 'Microsoft.ContainerService/managedClusters@2024-02-01' = { properties: { kubernetesVersion: k8sVersion } }` with `param k8sVersion string = '1.27'`; `.bicepparam` override; `linuxFxVersion: 'PYTHON|3.8'` → python 3.8; agentPools `orchestratorVersion`; flexible servers.
- [ ] **Step 2–4.** **Commit** `feat(core): bicep and ARM templates`.

### Task 12: Kubernetes/Helm/Kustomize/devcontainer features

**Files:** `yaml-images.ts`, new `helm-kustomize.ts`, `devcontainer.ts`, `aliases.json` (`helm` section). Tests: `yaml-images.test.ts`, new `helm-kustomize.test.ts`, `devcontainer.test.ts`.

- [ ] **Step 1: Failing tests:** `charts/x/templates/deploy.yaml` with `{{- if }}` → no scan error; `image: "{{ .Values.image }}"` → no finding; `Chart.yaml` dependency cert-manager `v1.12.0` → cert-manager 1.12; kustomize `images[].newTag`; devcontainer feature node `{version: "18"}` → nodejs 18.
- [ ] **Step 2–4.** **Commit** `feat(core): helm, kustomize and devcontainer features`.

### Task 13: Purl mapping audit

**Files:** `packages/core/src/catalog.ts`. Test: `catalog.test.ts`, `check-aliases.test.ts`.

- [ ] **Step 1: Failing tests:** every `aliases.json` npm/pypi/gem/composer/maven entry resolves to the same product with purls present; docker purl `pkg:docker/library/postgres` → `postgres` image name; purl type → Ecosystem table covers all types present in the fixture.
- [ ] **Step 2–4.** **Commit** `feat(core): complete purl-derived package mapping`.

### Task 14: New language/app version sources and images

**Files:** `aliases.json` (runtime, docker, javaVendors), `version-files.ts`, `node-manifest.ts`, `gradle.ts`, new `wrappers.ts` (gradle/maven wrapper, `.bazelversion`, `.terraform-version`, `.opentofu-version`), new `lang-manifests.ts` (sbt, mix.exs, PowerShell, cpanfile), `github-actions.ts` (`setup-java` vendors). Tests: `version-files.test.ts`, `manifests.test.ts`, new `wrappers.test.ts`, `lang-manifests.test.ts`, `dockerfile.test.ts`.

- [ ] **Step 1: Failing tests:** one per row of spec 6.2 and each image/vendor in 6.3 (gitlab `19.5.5-ee.0` → 19.5; gitlab-runner `alpine-v17.3.0` → 17.3; `amazonlinux:2` → amazon-linux 2).
- [ ] **Step 2–4.** **Commit** in two parts: `feat(core): wrapper and tool version files`, `feat(core): more languages, JDK vendors and images`.

### Task 15: GitLab pipeline model

**Files:** rewrite `packages/core/src/detectors/gitlab-ci.ts`; new `packages/core/src/detectors/gitlab/{load.ts,merge.ts,inputs.ts}`; `yaml-images.ts` (exclude `.gitlab-ci.y?(a)ml`); `engine/scan.ts` (dedupe; `readText` root containment). Tests: `gitlab-ci.test.ts` (extend), `scan.test.ts`.

- [ ] **Step 1: Failing tests:** `extends: .base` (string), list, 3-level, cycle; `!reference [.base, image]`; root `variables: PG: "13"` used in included `image: postgres:$PG`; included file's global variable used by root job; nested `IMG: postgres:$PG`; `include: local: 'ci/*.yml'` and `'**/*.yml'`; `project:`/`remote:`/`template:`/`component:` → hint finding; `spec: inputs: pg: default: "14"` + `$[[ inputs.pg ]]`, overridden by `with: inputs`; image inherited by two jobs → one finding, context lists both; `.gitlab/ci/build.yml` included from root → not scanned twice; unincluded `.gitlab/ci/x.yml` still scanned; `include: local: ../../x.yml` refused with warning; parse error in include → warning; engine dedupe gives unique ids.
- [ ] **Step 2–4.** **Commit** `feat(core): resolve gitlab extends, references, includes and inputs`.

### Task 16: GitHub runner label normalisation

**Files:** `github-actions.ts`; `docs/upstream/endoflife-date-windows-2019.md`. Test: `github-actions.test.ts`.

- [ ] **Step 1: Failing tests:** `ubuntu-24.04-arm` → `ubuntu-24.04-arm64`; `windows-11-arm` → `windows-11-arm64`; `macos-14-xlarge` → `macos-14-arm64`; `macos-15-large`/`macos-15-intel` → `macos-15`; `ubuntu-slim` detected; `ubuntu-latest` no finding; `windows-2019` finding with unknown cycle; `rawVersion` keeps the original label.
- [ ] **Step 2–4.** Write the upstream draft. **Commit** `fix(core): normalise GitHub runner labels`.

### Task 17: AI model matching

**Files:** `packages/core/src/matcher.ts`, `catalog.ts` (llm index), `messages.ts` (replacement), `types.ts` (`Ecosystem` `model`, `Source` `code`). Tests: `matcher.test.ts`, `messages.test.ts`.

- [ ] **Step 1: Failing tests:** `gpt-4o-2024-08-06` → openai-api-models `gpt-4o` via `custom.aliases`; `gpt-4-turbo` with no cycle → no match (not `gpt-4`); `claude-sonnet-4-5` ↔ `claude-sonnet-4-5-20250929`; message includes "Replace with claude-sonnet-5-5" when replacement is one id, omits it for "N/A"/free text.
- [ ] **Step 2–4.** **Commit** `feat(core): exact model id matching for llm products`.

### Task 18: AI source and config detectors (+ CDK literals)

**Files:** new `packages/core/src/detectors/{ai-models.ts,ai-config.ts,cdk.ts}`, `detectors/util/literals.ts`; `config/{defaults,load}.ts` + schema (`[ai] source_scan`); `engine/collect.ts` (size cap 1 MB, skip `*.min.*`). Tests: new `ai-models.test.ts`, `ai-config.test.ts`, `cdk.test.ts`, `config.test.ts`.

- [ ] **Step 1: Failing tests:** LangChain py `ChatOpenAI(model="gpt-3.5-turbo-0301")`; `init_chat_model("openai:gpt-4")`; JS `new ChatAnthropic({ model: "claude-2.1" })`; Vercel `openai('gpt-4o')`; LiteLLM `"anthropic/claude-3-opus-20240229"`; HF `InferenceClient(model="openai/gpt-oss-120b")` (not in catalog → unrecognised only when it matches the model-like pattern); file without prefilter imports → not scanned; `.ipynb` code cell; `source_scan = false` disables; `.env` `OPENAI_MODEL=gpt-4-0613`; LiteLLM `config.yaml`; Spring AI yml; `.claude/settings.json` `model`; >1 MB file skipped; CDK `Runtime.PYTHON_3_8` → aws-lambda `python3.8`, `KubernetesVersion.V1_27` → amazon-eks 1.27, `aws-cdk-lib` 2.x → amazon-cdk 2.
- [ ] **Step 2–4.** **Commit** `feat(core): detect AI model ids in code and config` and `feat(core): CDK runtime and version enums`.

### Task 19: Remaining review fixes

**Files:** `packages/cli/src/run.ts` (per-target config), `packages/cli/src/lsp/workspace.ts` (watchers), `config/defaults.ts` (excludes, `respect_gitignore`), `engine/collect.ts`, `engine/inline-ignore.ts`. Tests: `run.test.ts`, `server.test.ts`, `config.test.ts`, `inline-ignore.test.ts`.

- [ ] **Step 1: Failing tests:** two targets with different `api_base_url`/severities each honoured; LSP rescans on `.env`, `*.tfvars`, an included GitLab file and a `config.include` match; `.terraform/modules/x/main.tf` excluded by default; `respect_gitignore = true` skips ignored files, default does not; inline ignore splits each anchor file once (spy).
- [ ] **Step 2–4.** **Commit** `fix: per-target config, watcher coverage, default excludes`.

### Task 20: Docs, CHANGELOG, version bump, demo

**Files:** `README.md`, `packages/cli/README.md`, `packages/vscode/{README.md,CHANGELOG.md,package.json}`, `packages/cli/package.json`, `docs/demo/project/` (add `main.tf`, `.gitlab-ci.yml`, `app.py` with a retired model), regenerate `docs/demo/cli.svg`.

- [ ] **Step 1:** Document eoss (with behaviour change), IaC formats, `--tfstate`, Ansible, AI scanning and `[ai]` config, new excludes.
- [ ] **Step 2:** Minor bump both packages. Run full `npx vitest run`, `npm run typecheck`, `npm run build`; scan the demo project and this repo with the built CLI and check the output by eye.
- [ ] **Step 3: Commit** `docs: IaC, extended support and AI model scanning`; open draft PR to `main`.
