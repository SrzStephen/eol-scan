# Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix nine code-review findings on `feat/iac-ai-eol-expansion` (dedupe, watch, tfstate positions, GitLab includes, AKS node-pool extended support, SAM `!Ref`, Helm).

**Architecture:** Mostly local fixes inside existing detectors and the scan engine. The one cross-cutting addition is an
optional `parent` argument to `matchResource` plus an `extendedFrom: "parent"` row flag, which each IaC detector
(Terraform HCL, tfstate, Bicep, ARM) feeds by resolving a node pool's cluster.

**Tech Stack:** TypeScript (ESM, `tsc -b`), vitest, `yaml`, `picomatch`. Monorepo packages `packages/core`, `packages/cli`.

**Spec:** `docs/superpowers/specs/2026-11-18-review-fixes-design.md`

## Global Constraints

- Work in the existing worktree on branch `feat/iac-ai-eol-expansion`; one commit per task; never push to `main`.
- Every task: failing test first, then fix, then `npx vitest run` (whole suite) and `npm run typecheck` green before committing.
- Finding #10 (Ansible `**/*.y?(a)ml` glob, VS Code activation events) is out of scope — do not touch `ansible.ts` globs or `packages/vscode/package.json`.
- No CHANGELOG entry (0.3.0 is unreleased and these features are new in it).
- Findings must never carry attribute values other than the version and the extended-support attribute (existing secret-safety tests must stay green).
- Core detector tests use each test file's local `run(path, text, files?)` helper; multi-file scans use `scanFiles` from `packages/core/test/detectors/scan-helper.ts`.

## Review Focus

1. tfstate offset search meets the key text inside an escaped JSON string (e.g. `"policy": "{\"type\": \"aws_db_instance\"}"`) → must not anchor there. Test in Task 3.
2. Bicep node pool whose `parent:` is an `existing` cluster (no body to read) → no claim, not "declined". Test in Task 9.
3. HCL pool referencing a counted cluster `azurerm_kubernetes_cluster.main[0].id` → links to `main`. Test in Task 7.
4. GitLab include with `inputs: {}` vs no `inputs` → same key, loaded once. Test in Task 4.
5. A missing file looked up outside the scan root (`../shared/ci.yml`) → never added to `watch`. Test in Task 2.

---

### Task 1: Dedupe key includes the anchor (spec 1.1)

**Files:**
- Modify: `packages/core/src/engine/scan.ts:143-151`
- Test: `packages/core/test/engine/scan.test.ts`

**Interfaces:** Consumes `Finding.anchor?: { file: string; range: Range }`. Produces nothing new.

- [ ] **Step 1: Write the failing test** `it('findings sharing one written value but used from different places stay separate')`:

```ts
const r = await scanFiles({ 'main.tf': [
  'variable "rt" {\n  default = "python3.8"\n}',
  'resource "aws_lambda_function" "a" {\n  runtime = var.rt\n}',
  'resource "aws_lambda_function" "b" {\n  runtime = var.rt\n}',
].join('\n') });
const items = r.items.filter(i => i.product === 'aws-lambda');
expect(items).toHaveLength(2);
expect(new Set(items.map(i => i.anchorRange.start.line))).toEqual(new Set([4, 7]));
expect(new Set(items.map(i => i.id)).size).toBe(2);
```

- [ ] **Step 2: Run to verify it fails** — `npx vitest run packages/core/test/engine/scan.test.ts -t "different places"`; expected FAIL (length 1).
- [ ] **Step 3: Implement** — append `f.anchor?.file ?? ''` and the four anchor range numbers (or `''` each when absent) to the `k` array in the dedupe filter. Update the comment above it to say anchored findings from one value stay separate.
- [ ] **Step 4: Run the whole suite** — `npx vitest run`; expected all pass (`tfstate-fixture` still expects `findings.length - 2` items).
- [ ] **Step 5: Commit** — `fix(core): dedupe keeps findings that share a value but have different anchors`

### Task 2: Watch files that were looked up but missing (spec 1.2)

**Files:**
- Modify: `packages/core/src/engine/scan.ts` (the `watch` computation near the end of `scan`)
- Test: `packages/core/test/engine/scan.test.ts`

**Interfaces:** `ScanResult.watch?: string[]` unchanged in type; now also contains root-relative paths that were read and not found.

- [ ] **Step 1: Write the failing tests** `it('watches missing include targets')` and `it('never watches missing paths outside the root')`:

```ts
const r = await scanFiles({ '.gitlab-ci.yml': 'include:\n  - local: ci/build.yml\n  - local: ../shared/ci.yml\njob:\n  image: node:14\n  script: [x]\n' });
expect(r.watch).toContain('ci/build.yml');
expect((r.watch ?? []).some(w => w.startsWith('..'))).toBe(false);
```

- [ ] **Step 2: Run to verify it fails** — expected FAIL (`watch` lacks `ci/build.yml`).
- [ ] **Step 3: Implement** — drop the `v !== undefined` condition; keep entries that are not collected and are inside the root (reuse the existing `inside(root, rel)` helper used by `listDir`).
- [ ] **Step 4: Run the whole suite**; expected all pass (check `packages/cli/test/lsp/*` still green, since `watcherGlobs` consumes `watch`).
- [ ] **Step 5: Commit** — `fix(core): watch files the scan looked up but did not find`

### Task 3: Offset-based anchors in tfstate, real positions for stdin (spec 1.3)

**Files:**
- Modify: `packages/core/src/detectors/tfstate.ts` (the anchor search in `detect`, remove `synthetic`)
- Test: `packages/core/test/detectors/tfstate.test.ts`, `packages/core/test/detectors/tfstate-fixture.test.ts`

**Interfaces:** Produces internal helpers in `tfstate.ts`:
- `findKey(text: string, from: number, key: '"type"' | '"address"', want: string): { start: number; end: number } | undefined` — `start` is the key's opening quote, `end` is just past the value's closing quote; only matches a key that is a real JSON key (preceded, after whitespace, by `{` or `,`), which excludes occurrences inside string values.
- `posAt(lineStarts: number[], offset: number): Position` — binary search over precomputed line starts.

- [ ] **Step 1: Write the failing tests** in `tfstate.test.ts`:

```ts
it('minified show-json gives every resource its own position (file and stdin)', () => {
  const lam = (n: string) => ({ address: `aws_lambda_function.${n}`, mode: 'managed', type: 'aws_lambda_function', name: n, values: { runtime: 'python3.8' } });
  const text = JSON.stringify({ values: { root_module: { resources: ['a', 'b', 'c'].map(lam) } } });
  const d = allDetectors.find(x => x.id === 'tfstate')!;
  for (const path of ['plan.json', '<stdin>']) {
    const f = d.detect({ path, text }, { readFile: () => undefined });
    expect(f.map(x => x.range.start.line)).toEqual([0, 0, 0]);
    expect(new Set(f.map(x => x.range.start.character)).size).toBe(3);
    for (const x of f) expect(text.slice(x.range.start.character, x.range.end.character)).toBe(`"address":"${x.context}"`);
  }
});
it('never anchors on a key inside an escaped string value', () => {
  const text = state([
    { mode: 'managed', type: 'aws_iam_policy', name: 'p', instances: [{ attributes: { policy: '{"type": "aws_db_instance"}' } }] },
    { mode: 'managed', type: 'aws_db_instance', name: 'db', instances: [{ attributes: { engine: 'mysql', engine_version: '8.0.35' } }] },
  ]);
  const [f] = run('a.tfstate', text);
  expect(text.split('\n')[f!.range.start.line]).toMatch(/^\s*"type": "aws_db_instance",$/);
});
```

Also in `tfstate-fixture.test.ts` change the anchor slice assertion to ``toBe(`"type": "${type}"`)``. The existing `<stdin>` plan test in `tfstate.test.ts` still expects line `0` (its document is one line) and needs no change.

- [ ] **Step 2: Run to verify they fail** — `npx vitest run packages/core/test/detectors/tfstate*.test.ts`; expected FAIL (minified: characters not distinct / stdin 0:0; fixture slice has trailing comma).
- [ ] **Step 3: Implement** — replace the per-line loop with a text cursor (offset) and `findKey`; keep the per-`group` single search and `emit` placeholders; cursor moves to `end`. Delete `synthetic` and the `<stdin>` range branch; findings without a match keep the 0:0 range.
- [ ] **Step 4: Run the whole suite** (including `packages/cli/test/run.test.ts` `--tfstate` tests); expected all pass.
- [ ] **Step 5: Commit** — `fix(core): tfstate anchors by offset so minified plan JSON and stdin keep one item per resource`

### Task 4: GitLab — same template included with different inputs (spec 3.1)

**Files:**
- Modify: `packages/core/src/detectors/gitlab/load.ts:63-140` (`visited` → `stack` + `seen`)
- Test: `packages/core/test/detectors/gitlab-ci.test.ts`

**Interfaces:** `loadPipeline(rootPath, rootText, ctx, warn): Loaded` unchanged. Internal: `canonicalInputs(inputs: Map<string, string>): string` = JSON of entries sorted by key.

- [ ] **Step 1: Write the failing tests**:

```ts
const tpl = 'spec:\n  inputs:\n    job:\n    img:\n---\n"$[[ inputs.job ]]":\n  image: $[[ inputs.img ]]\n  script: [x]\n';
it('includes one template twice with different inputs', () => {
  const root = 'include:\n  - local: tpl.yml\n    inputs: { job: a, img: "node:14" }\n  - local: tpl.yml\n    inputs: { job: b, img: "python:3.7" }\n';
  expect(run('.gitlab-ci.yml', root, { 'tpl.yml': tpl }).map(f => `${f.product} ${f.version}`).sort()).toEqual(['nodejs 14', 'python 3.7']);
});
it('identical inputs (and inputs: {} vs none) load once', () => {
  const plain = 'job:\n  image: node:14\n  script: [x]\n';
  const root = 'include:\n  - local: p.yml\n  - local: p.yml\n    inputs: {}\n';
  expect(run('.gitlab-ci.yml', root, { 'p.yml': plain })).toHaveLength(1);
});
it('a self-include still terminates', () => {
  const warnings: string[] = [];
  run('.gitlab-ci.yml', 'include:\n  - local: .gitlab-ci.yml\njob:\n  image: node:14\n  script: [x]\n', {}, warnings);
});
```

Match the existing cycle behaviour in the third test: if the current code warns on a self-include, assert the same warning text; otherwise assert it returns one finding.

- [ ] **Step 2: Run to verify they fail** — expected FAIL on the first test (only `node 14`).
- [ ] **Step 3: Implement** — `stack: Set<string>` holds paths on the current include chain (add before `load`, delete after); `take` returns early when `stack.has(p)` (cycle) or `seen.has(key)` where `key = p + '\0' + canonicalInputs(inputs)`. Also interpolate map keys in `toVal` (`m.set(interpolate(k, file.inputs), v)`): GitLab allows inputs in job names, and without it both includes define the same literal key `$[[ inputs.job ]]` and merge into one job.
- [ ] **Step 4: Run the whole suite**; expected all pass.
- [ ] **Step 5: Commit** — `fix(core): gitlab loads a template once per distinct inputs`

### Task 5: GitLab — parse each include once per scan (spec 3.2)

**Files:**
- Modify: `packages/core/src/detectors/gitlab-ci.ts:114-135` (`includedByRoot`, `detect`)
- Test: `packages/core/test/detectors/gitlab-ci.test.ts`

**Interfaces:** Produces `rootPipeline(root: string, ctx: DetectContext): { loaded?: Loaded; error?: unknown }`, memoised per `ctx` in a `WeakMap<DetectContext, Map<string, …>>`; it calls `loadPipeline(root, text, ctx, (f, m) => ctx.warn?.(f, m))` (always the real warn, since `ctx.warn` dedupes). `includedByRoot` reads `loaded.files` from it; `detect` uses it when `ROOTS.includes(path)` and rethrows `error` so the scan still records an unparseable root.

- [ ] **Step 1: Write the failing test** `it('parses each include once across root and include detection')`: build a ctx whose `readFile` counts reads per path over `{ '.gitlab-ci.yml': root, '.gitlab/ci/a.yml': …, '.gitlab/ci/b.yml': … }` (root includes both by `local:`; the `.gitlab/ci/**` glob makes the detector scan them on their own too), call the gitlab detector's `detect` for `.gitlab/ci/a.yml`, then the root, then `.gitlab/ci/b.yml`, with that same ctx; `expect(reads.get('.gitlab/ci/a.yml')).toBe(1); expect(reads.get('.gitlab/ci/b.yml')).toBe(1)`; and both include files' own `detect` return `[]` (reported through the root).
- [ ] **Step 2: Run to verify it fails** — expected FAIL (2 reads each).
- [ ] **Step 3: Implement** `rootPipeline` and switch both call sites to it.
- [ ] **Step 4: Run the whole suite**; expected all pass (existing "unparseable root" and include-warning tests still green).
- [ ] **Step 5: Commit** — `perf(core): gitlab root pipeline is loaded once per scan`

### Task 6: Matcher — `extendedFrom: "parent"` (spec 2.1, 2.2)

**Files:**
- Modify: `packages/core/src/iac/resources.ts` (`Row`, `matchResource`), `packages/core/src/iac/resources.json` (rows `terraform.azurerm_kubernetes_cluster_node_pool`, `arm.Microsoft.ContainerService/managedClusters/agentPools`)
- Test: `packages/core/test/iac/resources.test.ts` (create if absent; else the existing matcher test file under `packages/core/test/iac/`)

**Interfaces — Produces:**
- `export interface Parent { type: string; get: Getter; label: string }`
- `matchResource(format: IacFormat, type: string, get: Getter, parent?: Parent): IacHit[]`
- `export function inheritsExtended(format: IacFormat, type: string): boolean` — true when any row of the type has `extendedFrom: 'parent'`; detectors call this to decide whether to resolve a parent.
- Row field `extendedFrom?: 'parent'`. With `parent`, the hit's extended status is the parent type's first row with an `extended` rule evaluated on `parent.get`; a reason gets `` ` (from cluster ${parent.label})` `` appended. Without `parent`, no `extendedSupport`.

- [ ] **Step 1: Write the failing tests**:

```ts
const g = (o: Record<string, string>): Getter => (p) => (o[p] !== undefined ? { text: o[p]! } : undefined);
const pool = g({ orchestrator_version: '1.28.5' });
it('node pool inherits the cluster status', () => {
  expect(matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool,
    { type: 'azurerm_kubernetes_cluster', get: g({ support_plan: 'AKSLongTermSupport' }), label: 'azurerm_kubernetes_cluster.main' })[0])
    .toMatchObject({ version: '1.28', extendedSupport: 'enrolled' });
  const d = matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool,
    { type: 'azurerm_kubernetes_cluster', get: g({ support_plan: 'KubernetesOfficial' }), label: 'azurerm_kubernetes_cluster.main' })[0]!;
  expect(d.extendedSupport).toBe('declined');
  expect(d.extendedSupportReason).toBe('support_plan = KubernetesOfficial (from cluster azurerm_kubernetes_cluster.main)');
});
it('node pool without a parent makes no claim', () => {
  const [h] = matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool);
  expect(h!.extendedSupport).toBeUndefined();
  expect(matchResource('arm', 'Microsoft.ContainerService/managedClusters/agentPools', g({ 'properties.orchestratorVersion': '1.28' }))[0]!.extendedSupport).toBeUndefined();
  expect(inheritsExtended('terraform', 'azurerm_kubernetes_cluster_node_pool')).toBe(true);
  expect(inheritsExtended('terraform', 'azurerm_kubernetes_cluster')).toBe(false);
});
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** — replace the two rows' `extended` blocks with `"extendedFrom": "parent"`; add `Parent`, `inheritsExtended`, and the branch in `matchResource` (compute `ext` from the parent rule when `row.extendedFrom === 'parent'`).
- [ ] **Step 4: Run the whole suite** — expected failures only in tests that pinned the old "declined" default for pools (`tfstate-fixture.test.ts` node pool rows, any `aks-extended.test.ts` / `bicep-arm.test.ts` pool cases): update those expectations to `extendedSupport` undefined for now (Tasks 7–9 restore linked values) and note each changed assertion in the commit body.
- [ ] **Step 5: Commit** — `fix(core): AKS node pools no longer claim extended support was declined; add parent inheritance`

### Task 7: Terraform HCL — link pool to cluster (spec 2.3, HCL)

**Files:**
- Modify: `packages/core/src/detectors/terraform.ts` (`resourceFindings`)
- Test: `packages/core/test/detectors/aks-extended.test.ts`

**Interfaces:** Consumes `Parent`, `inheritsExtended`, `matchResource(…, parent)` from Task 6, `bodyGetter`, `Scope.model.files`. Parent label is `azurerm_kubernetes_cluster.<name>`. Link rule: `kubernetes_cluster_id` expression's `text` matches `/^azurerm_kubernetes_cluster\.([A-Za-z_][\w-]*)(?:\[[^\]]*\])?\.id$/` and a `resource "azurerm_kubernetes_cluster" "<name>"` block exists in any file of `scope.model`.

- [ ] **Step 1: Write the failing tests** (via `scanFiles` or the file's `run`): cluster `main` with `support_plan = var.plan` (`variable "plan" { default = "AKSLongTermSupport" }`) in `cluster.tf`, pool in `pools.tf` with `kubernetes_cluster_id = azurerm_kubernetes_cluster.main.id`, `orchestrator_version = "1.27"` → pool finding `extendedSupport: 'enrolled'`; same with `"KubernetesOfficial"` → `'declined'`, reason ends `(from cluster azurerm_kubernetes_cluster.main)`; `kubernetes_cluster_id = azurerm_kubernetes_cluster.main[0].id` (counted cluster) → linked; `kubernetes_cluster_id = data.azurerm_kubernetes_cluster.x.id` → `extendedSupport` undefined; a pool inside a local child module whose cluster is in that module → linked.
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** — in `resourceFindings`, when `inheritsExtended('terraform', type)`, resolve the parent block as above and pass `{ type: 'azurerm_kubernetes_cluster', get: bodyGetter(cluster.body, clusterFile, scope), label }` to `matchResource`.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** — `feat(core): terraform node pools inherit their cluster's extended support`

### Task 8: tfstate — link pool to cluster by id, extend the fixture (spec 2.3 state, 2.4)

**Files:**
- Modify: `packages/core/src/detectors/tfstate.ts`, `packages/core/test/fixtures/tfstate/terraform.tfstate`
- Test: `packages/core/test/detectors/tfstate-fixture.test.ts`, `packages/core/test/detectors/tfstate.test.ts`

**Interfaces:** Consumes Task 6. Index: `Map<string, Instance>` of managed `azurerm_kubernetes_cluster` instances keyed by their `values.id` (string); label is the cluster instance's address.

- [ ] **Step 1: Edit the fixture and tests first.** In the fixture: add `"id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-synthetic/providers/Microsoft.ContainerService/managedClusters/aks-synthetic"` to `azurerm_kubernetes_cluster.aks` attributes and the same path ending `aks-lts` to `aks_lts`; add a node-pool resource `azurerm_kubernetes_cluster_node_pool.lts` (keep Terraform order: same type, name `lts` before `user`) with `orchestrator_version: "1.27.9"` and `kubernetes_cluster_id` = the `aks-lts` id. In `tfstate-fixture.test.ts`: findings `40`; Azure table adds `['azurerm_kubernetes_cluster_node_pool.lts', 'azure-kubernetes-service', '1.27', 'enrolled']` and `user` is `'declined'`; AKS reason test expects `why['azurerm_kubernetes_cluster_node_pool.user']` `toBe('support_plan = KubernetesOfficial (from cluster azurerm_kubernetes_cluster.aks)')`; scan tiers add `'azurerm_kubernetes_cluster_node_pool.lts azure-kubernetes-service': ['1.27', 'red', 'enrolled']`. In `tfstate.test.ts` add a plan-JSON case where the cluster has no `id` (unknown at plan time) → pool `extendedSupport` undefined.
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** — build the id index from `found` before the emit loop; pass `parent` for `inheritsExtended('terraform', inst.type)` instances whose `kubernetes_cluster_id` hits the index; the parent getter uses the same `collect` path logic as the instance getter.
- [ ] **Step 4: Run the whole suite** (secret-leak tests included).
- [ ] **Step 5: Commit** — `feat(core): tfstate node pools inherit their cluster's extended support`

### Task 9: Bicep and ARM — link agentPools to cluster (spec 2.3 Bicep/ARM)

**Files:**
- Modify: `packages/core/src/detectors/bicep-arm.ts` (`emit` gains `parent?: Parent`; `detectBicep` and the ARM `visit`)
- Test: `packages/core/test/detectors/bicep-arm.test.ts`

**Interfaces:** Consumes Task 6. `emit(file, symbol, type, get, out, parent?: Parent)`. Parent type `Microsoft.ContainerService/managedClusters`; label is the Bicep symbol, or the ARM cluster's `name` text.

- [ ] **Step 1: Write the failing tests**:
  - Bicep `resource aks 'Microsoft.ContainerService/managedClusters@2024-02-01' = { … properties: { supportPlan: 'AKSLongTermSupport', kubernetesVersion: '1.27' } }` plus `resource pool '…/agentPools@…' = { parent: aks, properties: { orchestratorVersion: '1.27' } }` → pool `enrolled`; with `supportPlan: 'KubernetesOfficial'` → `declined`, reason ends `(from cluster aks)`.
  - Bicep pool declared nested inside the cluster body → linked to it.
  - Bicep `resource aks '…' existing = { name: 'x' }` as `parent` → pool `extendedSupport` undefined.
  - ARM JSON: pool nested in the cluster's `resources` array → linked; top-level pool `"name": "aks1/user"` with a cluster `"name": "aks1"` → linked; `"name": "[concat(parameters('c'), '/user')]"` → undefined.
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** — Bicep: map symbol → resource (including nested, recording each nested resource's enclosing resource); parent = `parent:` ref target or the enclosing resource; `existing` → none. ARM: pass the enclosing cluster map into `visit`; for top-level pools split a literal name on `/` and look up a sibling cluster by literal name.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** — `feat(core): bicep and ARM agent pools inherit their cluster's extended support`

### Task 10: SAM templates — resolve `!Ref` Lambda runtimes (spec 3.3)

**Files:**
- Modify: `packages/core/src/detectors/cloudformation.ts:83-94` (delete `samCovers` and the skip; drop the `picomatch`/`SAM_GLOBS` imports if now unused)
- Test: `packages/core/test/detectors/iac.test.ts` (or the cloudformation test file holding SAM cases)

**Interfaces:** Consumes Task 1's dedupe.

- [ ] **Step 1: Write the failing tests** with `scanFiles`:

```ts
const head = 'AWSTemplateFormatVersion: "2010-09-09"\nTransform: AWS::Serverless-2016-10-31\n';
it('SAM template: !Ref runtime resolves through the parameter default', async () => {
  const r = await scanFiles({ 'template.yaml': `${head}Parameters:\n  Rt:\n    Type: String\n    Default: python3.8\nResources:\n  Fn:\n    Type: AWS::Lambda::Function\n    Properties:\n      Runtime: !Ref Rt\n` });
  expect(r.items.filter(i => i.product === 'aws-lambda').map(i => i.version)).toEqual(['python3.8']);
});
it('SAM template: a literal runtime is reported once', async () => {
  const r = await scanFiles({ 'template.yaml': `${head}Resources:\n  Fn:\n    Type: AWS::Lambda::Function\n    Properties:\n      Runtime: python3.8\n` });
  expect(r.items.filter(i => i.product === 'aws-lambda')).toHaveLength(1);
});
```

- [ ] **Step 2: Run to verify the first fails** (no item).
- [ ] **Step 3: Implement** the deletion.
- [ ] **Step 4: Run the whole suite.**
- [ ] **Step 5: Commit** — `fix(core): cloudformation reports Lambda runtimes in SAM templates, resolving !Ref`

### Task 11: Helm — root chart templates and version ranges (spec 3.4)

**Files:**
- Modify: `packages/core/src/detectors/yaml-images.ts:65` (`i >= 0`), `packages/core/src/detectors/helm-kustomize.ts:18` (regex `^v?=?(\d+(?:\.\d+)*)$`)
- Test: `packages/core/test/detectors/yaml-images.test.ts`, `packages/core/test/detectors/helm-kustomize.test.ts`

- [ ] **Step 1: Write the failing tests**:
  - `scanFiles({ 'Chart.yaml': 'apiVersion: v2\nname: x\nversion: 1.0.0\n', 'templates/deployment.yaml': '{{- if .Values.on }}\nimage: node:14\n{{- end }}\n' }, { include: ['templates/*.yaml'] })` → `errors` empty and no `nodejs` item.
  - Chart.yaml dependencies with versions `~1.11`, `^1.11`, `>=1.2` → no finding; `1.11.0` and `v1.11.0` → finding with version `1.11.0` (use a chart name present in `helmProducts`, e.g. the one existing tests use).
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** both one-line changes.
- [ ] **Step 4: Run the whole suite** and `npm run typecheck`.
- [ ] **Step 5: Commit** — `fix(core): helm root charts are recognised and chart version ranges are skipped`

---

## Finish

- [ ] `npx vitest run` and `npm run typecheck` green; `git push` the branch.
