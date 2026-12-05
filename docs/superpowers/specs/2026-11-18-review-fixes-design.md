# Review fixes for `feat/iac-ai-eol-expansion` — design

Date: 2026-11-18. Branch: `feat/iac-ai-eol-expansion` (unreleased 0.3.0, so no changelog or migration notes).

## Goal

Fix nine of the ten findings from the 2026-11-17 code review of this branch (the 42 commits on top of `main`).
Finding #10 (Ansible catch-all `**/*.y?(a)ml` glob and the matching VS Code activation events, including the
duplicate `**/*.{ts,js,mjs,cjs,py}` event) is **out of scope** by decision.

Success: every fix has a test that fails before the change and passes after it; `npm test` and `npm run typecheck`
stay green; each fix is its own commit on the branch.

| # | Finding | Section |
|---|---------|---------|
| 1 | Dedupe merges different resources that share one written value | 1.1 |
| 2 | Minified `terraform show -json` and `<stdin>` collapse resources | 1.3 |
| 3 | GitLab: same template included twice with different `inputs:` is scanned once | 3.1 |
| 4 | SAM templates: `AWS::Lambda::Function` `Runtime: !Ref Param` yields nothing | 3.3 |
| 5 | AKS node pools always "extended support declined" | 2 |
| 6 | Missing files the scan looked up are never watched | 1.2 |
| 7 | Helm chart at repository root not recognised | 3.4 |
| 8 | Helm chart `^`/`~` ranges reported as exact pins | 3.4 |
| 9 | GitLab includes parsed twice per scan | 3.2 |

## 1. Scan engine and state / plan JSON

### 1.1 Dedupe key includes the anchor (#1) — `packages/core/src/engine/scan.ts`

The post-precedence dedupe key is today `file, range, product-or-name, version`. Add the anchor: `anchor.file` and
`anchor.range` (empty when the finding has no anchor). Effect:

- Split: findings resolved from the same written value but used from different places — two Terraform resources with
  `runtime = var.rt`, two Bicep resources using one param, two Ansible tasks sharing a var. Each becomes its own item
  anchored on its own usage line, so inline `eol-ignore` works per resource.
- Still merged: two detectors reporting the same literal (same range, no anchor); a GitLab image reached twice
  (GitLab findings never set an anchor); several instances of one state resource at one version (same range, no anchor).

### 1.2 Watch files that were looked up but missing (#6) — `packages/core/src/engine/scan.ts`

`watch` keeps `textCache` entries whose value is defined. Also keep entries whose value is `undefined` (looked up,
not found) and that are inside the root and not collected. A missing GitLab include target, `ansible.cfg`, or role
defaults file then gets a watcher glob in the language server, and creating it triggers a rescan.

### 1.3 Offset-based anchors in tfstate (#2) — `packages/core/src/detectors/tfstate.ts`

Replace the per-line search with a search over the whole text by character offset: from the cursor offset, find the
next occurrence of the key (`"type"` for v4 state, `"address"` for show-json) whose value, after optional whitespace and
`:`, starts with the JSON-encoded wanted string; convert the match offset to `{line, character}`; move the cursor past
the match. The range spans from the key's opening quote to the end of the value string (on one line). The existing
one-search-per-resource grouping and data-source placeholders are unchanged.

Remove the `<stdin>` special case: stdin input gets real positions into the piped text (JSON/SARIF show
`<stdin>:1:<col>`).

The range covers exactly `"type": "<type>"` (or `"address": "<addr>"`) without any trailing comma, so it is the same
on pretty-printed and minified input. `tfstate-fixture.test.ts` changes its asserted slice from `"type": "${type}",`
to `"type": "${type}"`; `tfstate.test.ts` assertions using `toContain` are unaffected.

Tests: minified show-json with three `python3.8` lambdas → three items with distinct columns on line 0, both as a file
(`extraInputs` path) and as `<stdin>`.

## 2. AKS node pools inherit the cluster's extended support (#5)

### 2.1 Table — `packages/core/src/iac/resources.json`

`terraform.azurerm_kubernetes_cluster_node_pool` and `arm.Microsoft.ContainerService/managedClusters/agentPools`:
remove the `extended` block (whose `"default": "declined"` is false for a pool) and add `"extendedFrom": "parent"`.
Inline pools that already read the cluster's own attribute (`agentPoolProfiles`, Terraform `default_node_pool` via the
cluster row) are unchanged.

### 2.2 Matcher — `packages/core/src/iac/resources.ts`

`matchResource(format, type, get, parent?)` where `parent?: { type: string; get: Getter; label: string }`.

- Row with `extendedFrom: "parent"` and a `parent`: evaluate the parent type's own `extended` rule (first row of the
  parent type that has one) against `parent.get`. Result is the parent's status; a declined reason gets
  ` (from cluster <label>)` appended.
- Row with `extendedFrom: "parent"` and no `parent`: no `extendedSupport` (no claim). The pool then classifies with the
  product's normal timing (eoss while AKS LTS covers the cycle, then red).

### 2.3 Parent resolution per format

- **Terraform HCL** (`detectors/terraform.ts`): for a resource whose row has `extendedFrom`, read the
  `kubernetes_cluster_id` expression. If it is the traversal `azurerm_kubernetes_cluster.<name>.id`, find
  `resource "azurerm_kubernetes_cluster" "<name>"` in the same `DirModel` (any file of the module directory) and build
  its getter with `bodyGetter` in the same scope, so `var.`/`local.` in the cluster's `support_plan` resolve. Anything
  else (data source, literal string, module output) → no parent. Applies to root and local child modules alike.
- **tfstate / show-json** (`detectors/tfstate.ts`): index managed `azurerm_kubernetes_cluster` instances by their
  `id` attribute; a pool whose `kubernetes_cluster_id` equals an indexed id gets that cluster as parent.
- **Bicep** (`detectors/bicep-arm.ts`): `parent: <symbol>` → the resource with that symbol; a resource declared
  nested in the cluster's body → the enclosing resource.
- **ARM JSON** (`detectors/bicep-arm.ts`): a resource nested in the cluster's `resources` array → the enclosing
  resource; a top-level `agentPools` resource with a literal name `cluster/pool` → the cluster resource with literal
  name `cluster`. Expression names (`[concat(...)]`) → no parent.

`extendedFrom` is the only addition to the table's row schema; how a parent is found lives in each detector, not in
the table.

### 2.4 Fixture

`fixtures/tfstate/terraform.tfstate` clusters gain realistic `id` attributes; `azurerm_kubernetes_cluster_node_pool.user`
keeps pointing at `aks` (now declined *with the cluster's reason*); add `azurerm_kubernetes_cluster_node_pool.lts`
pointing at `aks_lts` (enrolled). Update `tfstate-fixture.test.ts` expectations accordingly (40 findings instead of 39,
the Azure table, the AKS reason test, and the scan tier table).

Tests per format (HCL, state, Bicep, ARM): pool on an LTS cluster → enrolled; pool on a non-LTS cluster → declined
with "from cluster"; pool with no resolvable parent → `extendedSupport` undefined.

## 3. GitLab, SAM, Helm

### 3.1 Repeated includes with different inputs (#3) — `packages/core/src/detectors/gitlab/load.ts`

Replace the pipeline-wide `visited: Set<path>` with:

- `stack: Set<path>` — files on the current include chain; including one again is a cycle (keep the existing cycle
  handling / warning).
- `seen: Set<string>` keyed by `path + '\0' + canonical(inputs)`, where `canonical` serialises the resolved inputs
  map with keys sorted. The same file with identical inputs loads once; with different inputs it loads once per
  distinct inputs.

Test: `.gitlab-ci.yml` including `tpl.yml` with `{job: a, img: node:14}` and `{job: b, img: python:3.7}` reports both
images; including it twice with identical inputs reports once; a self-include still terminates with a warning.

### 3.2 Parse each include once per scan (#9) — `packages/core/src/detectors/gitlab-ci.ts`

`includedByRoot` keeps its per-`DetectContext` memo of root → included paths, but the memo is populated from the
`loadPipeline` result of the root itself: whichever runs first (the root's `detect`, or an included file's
`includedByRoot` check) calls a shared memoised `rootPipeline(root, ctx)` that returns the loaded pipeline, and both
use it. Each file is parsed once per scan. Test: a counting `readFile` over a root with two includes sees each include
read exactly once.

### 3.3 SAM `!Ref` runtimes (#4) — `packages/core/src/detectors/cloudformation.ts`

Delete `samCovers` and its `AWS::Lambda::Function` skip. The cloudformation detector resolves `!Ref` to parameter
defaults; literal runtimes reported by both detectors share file, range, product and version and are merged by the
dedupe (1.1). Remove the now-unused `SAM_GLOBS` import if nothing else uses it (keep the export; the sam detector uses
it). Out of scope: `!Ref` inside `AWS::Serverless::Function`.

Test: `template.yaml` with `Parameters.Rt.Default: python3.8` and `Runtime: !Ref Rt` → one `aws-lambda python3.8`
item; a literal `Runtime: python3.8` → exactly one item.

### 3.4 Helm (#7, #8)

- `packages/core/src/detectors/yaml-images.ts` `inChartTemplates`: loop `i >= 0` so a root `Chart.yaml` with
  `templates/` is recognised. Test: root `Chart.yaml` + `templates/deployment.yaml` containing `{{- if }}` matched via
  `include` → no parse error, no findings.
- `packages/core/src/detectors/helm-kustomize.ts` `chartFinding`: version regex `^v?=?(\d+(?:\.\d+)*)$`. Test:
  `~1.11`, `^1.11`, `>=1.2` → no finding; `1.11.0` and `v1.11.0` → finding.

## Order and process

TDD per fix, full suite + typecheck, one commit per fix, in this order: 1.1+1.2 (engine), 1.3 (tfstate offsets),
3.1+3.2 (GitLab), 2 (AKS), 3.3 (SAM, depends on 1.1), 3.4 (Helm). Work happens in the existing worktree on
`feat/iac-ai-eol-expansion`.
