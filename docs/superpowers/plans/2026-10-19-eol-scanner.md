# eol-scan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a scanner that flags end-of-life components in a repository using endoflife.date. It ships as a core library, an `eol-scan` CLI / pre-commit hook, an `eol-lsp` language server, and a VS Code extension.

**Architecture:** An npm-workspaces TypeScript monorepo with three packages:
- `packages/core`: pure scanning logic. Detectors parse files, then a catalog, matcher, classifier and resolver turn the findings into classified items. It also holds the cached HTTP client with system trust store CA handling.
- `packages/cli`: the `eol-scan` and `eol-lsp` binaries, built on core.
- `packages/vscode`: a thin LanguageClient plus tree view, decorations and status bar. It bundles the server.

**Tech Stack:** Node ≥ 22.15, TypeScript 7, esbuild 0.28, vitest 5. Libraries: undici 8, smol-toml 1.9, yaml 2.9, jsonc-parser 3.3, fast-xml-parser 5.11, ajv 8, semver 7, tinyglobby 0.2, picomatch 4, commander 15, picocolors 1, vscode-languageserver / vscode-languageclient 10.1. Packaging: @vscode/vsce 4, ovsx 1.3; tests use @vscode/test-electron 3.1.

**Spec:** `docs/superpowers/specs/2026-10-19-eol-scanner-design.md`. Read §2 (tiers) and §4 (detectors) before any task that touches them.

## Global Constraints

- **Node version:** `"engines": { "node": ">=22.15" }` in every package.json. The VS Code extension uses `"engines": { "vscode": "^1.101.0" }`.
- **Module format and strictness:** ESM everywhere (`"type": "module"`); TypeScript `strict: true`, `module`/`moduleResolution` `nodenext`.
- **No clock reads in core:** core never calls `new Date()` / `Date.now()` directly. `today` is a `YYYY-MM-DD` string in **local** time, produced only by `todayIso()` in `packages/core/src/dates.ts` and passed in.
- **Paths:** file paths inside core are POSIX and relative to the scan root.
- **Ranges:** LSP-compatible, 0-based `{ start: { line, character }, end: { line, character } }`.
- **Tier order:** red → yellow → orange (first match wins).
  - **Default severities:** red=`error`, yellow=`warning`, orange=`information`.
  - **Diagnostic codes:** red `EOL001`, orange `EOL002`, yellow `EOL003`, unknown `EOL000`.
  - **Urgency order** for `--fail-on`: orange < yellow < red.
- **Defaults:** cache TTL 48 h; yellow `days` 30; API base `https://endoflife.date/api/v1`; catalog endpoint `{api_base_url}/products/full`.
- **Cache directory:** `EOL_SCAN_CACHE_DIR` if set. Otherwise `$XDG_CACHE_HOME/eol-scan` or `~/.cache/eol-scan` (Linux), `~/Library/Caches/eol-scan` (macOS), `%LOCALAPPDATA%\eol-scan` (Windows).
- **Config file:** `.eolrc.toml`, keys in snake_case. Schema URL `https://unpkg.com/eol-scan/schema/eolrc.schema.json`; the schema file is shipped inside the `eol-scan` npm package at `schema/eolrc.schema.json`.
- **Names:**
  - npm package `eol-scan` (bins `eol-scan`, `eol-lsp`); core package `@eol-scan/core` (private, bundled).
  - VS Code extension `eol-scan`, publisher `eol-scan`. The user must own that publisher id to publish; packaging a `.vsix` does not need it.
- **Default excluded directories:** `**/node_modules/**`, `**/.git/**`, `**/vendor/**`, `**/.venv/**`, `**/dist/**`.
- **Colours:** `eol.redColor` `#e51400`, `eol.orangeColor` `#f48c06`, `eol.yellowColor` `#e5c400`.
- **Git:** commit after every task with a conventional-commit message.

## Review Focus

1. **CRLF line endings and Windows-style paths.**
   - Expect: ranges land on the right column in CRLF files.
   - Expect: `[[ignore]] file` globs match regardless of OS separators.
   - Pinned in Task 7 (`version-files CRLF`) and Task 4 (`matchIgnore normalises separators`).
2. **Multi-stage Dockerfiles.** `FROM builder AS final`, `FROM scratch`, `FROM --platform=$BUILDPLATFORM node:18 AS deps` and stage-name references must never produce findings. The flag must be skipped. Pinned in Task 12.
3. **Monorepos with several manifests.**
   - Expect: a root `.nvmrc` does not suppress `packages/api/package.json` `engines.node`.
   - Precedence is applied per directory. Pinned in Task 8 (`precedence is per directory`).
4. **Half-written or malformed files** (the LSP sees files mid-save, invalid JSON/YAML/TOML).
   - Expect: one bad file is reported in `errors` and every other file's findings survive. Pinned in Task 8 (`detector failure is isolated`).
5. **Local-date boundary.**
   - Expect: a user at UTC−8 at 17:00 on the EOL date's eve sees "tomorrow", not "today".
   - `todayIso` uses local calendar fields. Pinned in Task 1 (`todayIso uses local date`).

---

## Phase 1 — Core foundation

### Task 1: Monorepo scaffold, shared types, dates, classifier

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `packages/core/package.json`, `packages/core/tsconfig.json`
- Create: `packages/core/src/types.ts`, `packages/core/src/dates.ts`, `packages/core/src/classify.ts`, `packages/core/src/index.ts`
- Test: `packages/core/test/dates.test.ts`, `packages/core/test/classify.test.ts`

**Interfaces:**
- Produces (`types.ts`):
```ts
export type Tier = 'red' | 'yellow' | 'orange' | 'ok' | 'unknown';
export type Severity = 'error' | 'warning' | 'information' | 'hint';
export type Source = 'lock' | 'versionfile' | 'range' | 'image' | 'ci' | 'iac';
export type Ecosystem = 'runtime' | 'docker' | 'npm' | 'pypi' | 'gem' | 'composer' | 'maven' | 'nuget' | 'golang';
export interface Position { line: number; character: number }
export interface Range { start: Position; end: Position }
export interface Release {
  name: string; codename: string | null; label: string; releaseDate: string;
  isLts: boolean; isEol: boolean; eolFrom: string | null;
  isEoas?: boolean; eoasFrom?: string | null; isMaintained: boolean;
  latest: { name: string; date: string; link: string | null } | null;
}
export interface Product {
  name: string; label: string; aliases: string[];
  identifiers: { type: string; id: string }[]; releases: Release[]; // newest first, as served
  links: { html: string };
}
export interface RawCatalogFile { schema_version: string; generated_at: string; total: number; result: Product[] }
export interface TierSetting { enabled: boolean; severity: Severity }
export interface TierConfig { red: TierSetting; yellow: TierSetting & { days: number }; orange: TierSetting }
export interface Classification { tier: 'red' | 'yellow' | 'orange' | 'ok'; kind?: 'eol' | 'eoas'; date?: string; daysUntil?: number }
```
- Produces (`dates.ts`):
  - `todayIso(clock?: Date): string`
  - `daysBetween(fromIso: string, toIso: string): number` (UTC calendar-day difference, `to − from`)
- Produces (`classify.ts`): `classify(release: Release, today: string, tiers: TierConfig): Classification`

- [ ] **Step 1: Scaffold the workspace**

Root `package.json`:
- `"private": true`, `"workspaces": ["packages/*"]`, `"type": "module"`
- scripts: `"test": "vitest run"`, `"typecheck": "tsc -b packages/core packages/cli packages/vscode"`
- devDependencies: `typescript@^7.0.2`, `vitest@^5.0.5`, `esbuild@^0.28.2`, `@types/node@^26.6.5`

`vitest.config.ts` uses `test.projects: ['packages/*']`. `.gitignore`: `node_modules`, `dist`, `*.vsix`, `.vscode-test`. Then run `npm install`.

- [ ] **Step 2: Write failing tests**

```ts
// packages/core/test/dates.test.ts
it('todayIso uses local date', () => {
  const d = new Date(2026, 9, 18, 17, 0, 0); // local 2026-10-18 17:00
  expect(todayIso(d)).toBe('2026-10-18');
});
it('daysBetween counts calendar days', () => {
  expect(daysBetween('2026-10-19', '2026-11-12')).toBe(24);
  expect(daysBetween('2026-10-19', '2026-10-19')).toBe(0);
  expect(daysBetween('2026-10-19', '2026-10-01')).toBe(-18);
});

// packages/core/test/classify.test.ts
const T = '2026-10-19';
const tiers: TierConfig = { red: { enabled: true, severity: 'error' }, yellow: { enabled: true, severity: 'warning', days: 30 }, orange: { enabled: true, severity: 'information' } };
const rel = (p: Partial<Release>): Release => ({ name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: false, eolFrom: null, isMaintained: true, latest: null, ...p });

it.each([
  ['isEol true',                rel({ isEol: true, eolFrom: '2024-10-07' }),              { tier: 'red', kind: 'eol', date: '2024-10-07' }],
  ['eol date reached today',    rel({ eolFrom: '2026-10-19' }),                            { tier: 'red', kind: 'eol', date: '2026-10-19' }],
  ['isEol true with null date', rel({ isEol: true, eolFrom: null }),                       { tier: 'red', kind: 'eol' }],
  ['eol + eoas both past',      rel({ isEol: true, eolFrom: '2024-10-07', isEoas: true, eoasFrom: '2021-05-03' }), { tier: 'red', kind: 'eol', date: '2024-10-07' }],
  ['eol in 24 days',            rel({ eolFrom: '2026-11-12' }),                            { tier: 'yellow', kind: 'eol', date: '2026-11-12', daysUntil: 24 }],
  ['eol in exactly 30 days',    rel({ eolFrom: '2026-11-18' }),                            { tier: 'yellow', kind: 'eol', date: '2026-11-18', daysUntil: 30 }],
  ['eol in 31 days, no eoas',   rel({ eolFrom: '2026-11-19' }),                            { tier: 'ok' }],
  ['yellow beats orange',       rel({ eolFrom: '2026-11-12', isEoas: true, eoasFrom: '2024-01-01' }), { tier: 'yellow', kind: 'eol', date: '2026-11-12', daysUntil: 24 }],
  ['eoas past, eol far',        rel({ eolFrom: '2027-04-30', isEoas: true, eoasFrom: '2025-10-21' }), { tier: 'orange', kind: 'eoas', date: '2025-10-21' }],
  ['eoas date reached today',   rel({ eolFrom: '2029-10-31', eoasFrom: '2026-10-19' }),    { tier: 'orange', kind: 'eoas', date: '2026-10-19' }],
  ['eoas within 30d is not yellow', rel({ eolFrom: '2030-01-01', isEoas: false, eoasFrom: '2026-11-01' }), { tier: 'ok' }],
  ['no eoas fields',            rel({ eolFrom: '2030-01-01' }),                            { tier: 'ok' }],
  ['null eol, not eol',         rel({ eolFrom: null, isEol: false }),                      { tier: 'ok' }],
])('%s', (_n, r, expected) => expect(classify(r, T, tiers)).toEqual(expected));

it('disabled tier yields ok, not demotion', () => {
  const off = { ...tiers, red: { ...tiers.red, enabled: false } };
  expect(classify(rel({ isEol: true, eolFrom: '2024-10-07', isEoas: true, eoasFrom: '2021-01-01' }), T, off)).toEqual({ tier: 'ok' });
  const yOff = { ...tiers, yellow: { ...tiers.yellow, enabled: false } };
  expect(classify(rel({ eolFrom: '2026-11-12', isEoas: true, eoasFrom: '2024-01-01' }), T, yOff)).toEqual({ tier: 'ok' });
});
it('respects custom yellow days', () => {
  expect(classify(rel({ eolFrom: '2027-01-01' }), T, { ...tiers, yellow: { ...tiers.yellow, days: 90 } }).tier).toBe('yellow');
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run packages/core/test/dates.test.ts packages/core/test/classify.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 4: Implement `types.ts`, `dates.ts`, `classify.ts`**

- `classify` evaluates the spec §2 predicates in order red → yellow → orange.
- If the matched tier is disabled, it returns `{ tier: 'ok' }`.
- ISO date strings compare lexicographically.
- `index.ts` re-exports everything.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run packages/core`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat(core): workspace scaffold, types, dates and tier classifier"
```

---

### Task 2: Catalog fixture, catalog index and product resolution

**Files:**
- Create: `scripts/make-catalog-fixture.mjs`, `packages/core/test/fixtures/catalog.json` (generated), `packages/core/src/aliases.json`, `packages/core/src/catalog.ts`
- Test: `packages/core/test/catalog.test.ts`

**Interfaces:**
- Consumes: `Product`, `RawCatalogFile`, `Ecosystem` (Task 1).
- Produces:
```ts
export interface Catalog {
  schemaVersion: string; generatedAt: string;
  get(name: string): Product | undefined;
  resolve(ecosystem: Ecosystem, name: string): Product | undefined;
  codenames(product: string): Record<string, string>; // from aliases.json, lower-case keys
  all(): Product[];
}
export function buildCatalog(raw: RawCatalogFile): Catalog;
export function normalisePurl(purl: string): string; // 'pkg:<type>/<namespace/name>' lower-cased type, %40 decoded, qualifiers/version/subpath stripped, docker 'library/' removed
```

- [ ] **Step 1: Write `scripts/make-catalog-fixture.mjs <out>`**

- It fetches `https://endoflife.date/api/v1/products/full` and keeps only these products, plus the envelope (`schema_version`, `generated_at`, `total`):
  `nodejs python ruby go rust dotnet eclipse-temurin amazon-corretto azul-zulu ubuntu debian alpine-linux postgresql mysql redis nginx angular vue electron nextjs nuxt react django rails laravel symfony spring-boot php terraform aws-lambda amazon-rds-postgresql amazon-rds-mysql amazon-eks github-actions-runner-images macos windows-server`
- Run it once: `node scripts/make-catalog-fixture.mjs packages/core/test/fixtures/catalog.json`
- Commit the output. Tests pin the dates below, which are historic and stable.

- [ ] **Step 2: Write `aliases.json`**

Shape: `{ "runtime": {}, "docker": {}, "npm": {}, "pypi": {}, "gem": {}, "composer": {}, "maven": {}, "nuget": {}, "javaVendors": {}, "codenames": {} }`. Minimum entries:
- **runtime:** `node, nodejs → nodejs`; `python → python`; `ruby → ruby`; `go, golang → go`; `rust → rust`; `dotnet → dotnet`; `java, temurin → eclipse-temurin`; `php → php`; `terraform → terraform`
- **docker** (in addition to the catalog's purls): `node → nodejs`; `python → python`; `golang → go`; `postgres → postgresql`; `mysql`; `redis`; `nginx`; `ruby`; `php`; `ubuntu`; `debian`; `alpine → alpine-linux`; `eclipse-temurin`; `amazoncorretto → amazon-corretto`; `azul/zulu-openjdk → azul-zulu`; `mcr.microsoft.com/dotnet/sdk, mcr.microsoft.com/dotnet/aspnet, mcr.microsoft.com/dotnet/runtime → dotnet`
- **npm:** `@angular/core → angular`; `vue`; `electron`; `next → nextjs`; `nuxt`; `react`
- **pypi:** `django`
- **gem:** `rails`
- **composer:** `laravel/framework → laravel`; `symfony/symfony, symfony/http-kernel → symfony`
- **maven:** `org.springframework.boot/spring-boot, org.springframework.boot/spring-boot-starter-parent → spring-boot`
- **javaVendors:** `temurin → eclipse-temurin`; `tem → eclipse-temurin`; `corretto → amazon-corretto`; `amzn → amazon-corretto`; `zulu → azul-zulu`
- **codenames.ubuntu:** `focal → 20.04`; `jammy → 22.04`; `noble → 24.04`; `plucky → 25.04`; `questing → 25.10`; `resolute → 26.04`

- [ ] **Step 3: Write failing tests**

```ts
const cat = buildCatalog(JSON.parse(readFileSync(fixture('catalog.json'), 'utf8')));
it('gets products by name', () => expect(cat.get('python')?.label).toBe('Python'));
it.each([
  ['docker', 'python', 'python'], ['docker', 'library/python', 'python'], ['docker', 'docker.io/library/node', 'nodejs'],
  ['docker', 'postgres', 'postgresql'], ['docker', 'alpine', 'alpine-linux'], ['docker', 'mcr.microsoft.com/dotnet/aspnet', 'dotnet'],
  ['npm', '@angular/core', 'angular'], ['npm', 'next', 'nextjs'], ['pypi', 'Django', 'django'], ['gem', 'rails', 'rails'],
  ['maven', 'org.springframework.boot/spring-boot', 'spring-boot'], ['composer', 'laravel/framework', 'laravel'],
  ['runtime', 'node', 'nodejs'], ['runtime', 'golang', 'go'],
])('resolve(%s, %s) → %s', (eco, name, product) => expect(cat.resolve(eco as Ecosystem, name)?.name).toBe(product));
it('returns undefined for libraries endoflife.date does not track', () => expect(cat.resolve('npm', 'left-pad')).toBeUndefined());
it('normalisePurl', () => {
  expect(normalisePurl('pkg:npm/%40angular/core@15.2.0')).toBe('pkg:npm/@angular/core');
  expect(normalisePurl('pkg:docker/library/python?tag=3.8')).toBe('pkg:docker/python');
  expect(normalisePurl('pkg:PyPI/Django')).toBe('pkg:pypi/django');
});
it('exposes ubuntu codenames', () => expect(cat.codenames('ubuntu').jammy).toBe('22.04'));
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npx vitest run packages/core/test/catalog.test.ts` — Expected: FAIL.

- [ ] **Step 5: Implement `buildCatalog` and `normalisePurl` in `catalog.ts`**

`resolve` looks up, in order:
1. The purl index, built from every `identifiers[]` entry of `type: 'purl'` via `normalisePurl`. The lookup key is `normalisePurl('pkg:' + eco + '/' + name)`, after stripping the `docker.io/` or `index.docker.io/` registry prefix for docker.
2. `aliases[eco][name]` (case-insensitive for pypi).
3. For `runtime` only: `get(name)`.

- [ ] **Step 6: Run test to verify it passes** — Expected: PASS.

- [ ] **Step 7: Commit** — `git commit -m "feat(core): catalog index, purl normalisation and alias map"`

---

### Task 3: Version matcher, range lower bounds, messages

**Files:**
- Create: `packages/core/src/matcher.ts`, `packages/core/src/ranges.ts`, `packages/core/src/messages.ts`
- Test: `packages/core/test/matcher.test.ts`, `packages/core/test/ranges.test.ts`, `packages/core/test/messages.test.ts`

**Interfaces:**
- Consumes: `Catalog` (Task 2); `classify`, `Classification`, `TierConfig` (Task 1).
- Produces:
```ts
// matcher.ts
export function matchCycle(product: Product, version: string, codenames?: Record<string, string>): Release | undefined;
// ranges.ts
export type RangeFlavor = 'npm' | 'pep440' | 'ruby' | 'composer';
export function lowerBound(range: string, flavor: RangeFlavor): string | undefined;
// messages.ts
export interface MessageInput { product: string; cycle: string; source: Source; context: string; release: Release; classification: Classification; latest?: Release }
export function formatMessage(m: MessageInput): string;
export function latestSupported(product: Product, today: string): Release | undefined; // newest release classified 'ok' with all tiers enabled at defaults
export function unknownMessage(name: string, rawVersion: string, context: string, productKnown: boolean): string;
```

- [ ] **Step 1: Write failing tests**

```ts
// matcher.test.ts (uses fixture catalog `cat`)
it.each([
  ['python', '3.12.4', '3.12'], ['python', '3.8', '3.8'], ['nodejs', '20.11.1', '20'], ['nodejs', '16', '16'],
  ['ubuntu', '22.04', '22.04'], ['debian', 'bookworm', '12'], ['debian', 'Bookworm', '12'],
  ['aws-lambda', 'nodejs16.x', 'nodejs16.x'], ['github-actions-runner-images', 'ubuntu-22.04', 'ubuntu-22.04'],
  ['windows-server', '2022', '2022'], ['dotnet', '6.0', '6'], ['alpine-linux', '3.18.4', '3.18'],
  ['python', '3', '3.15'],              // floating major → newest 3.x
  ['nodejs', 'latest', '26'], ['nodejs', 'lts', '24'],   // `lts` = newest release with isLts && !isEol
])('%s %s → %s', (p, v, cycle) => expect(matchCycle(cat.get(p)!, v, cat.codenames(p))?.name).toBe(cycle));
it('ubuntu codename via aliases', () => expect(matchCycle(cat.get('ubuntu')!, 'jammy', cat.codenames('ubuntu'))?.name).toBe('22.04'));
it('does not match across dot boundary', () => expect(matchCycle(cat.get('python')!, '3.1')?.name).toBe('3.1')); // not 3.10
it('unknown version', () => expect(matchCycle(cat.get('python')!, '9.9')).toBeUndefined());

// ranges.test.ts
it.each([
  ['>=16', 'npm', '16.0.0'], ['^18.2', 'npm', '18.2.0'], ['>=14 <21', 'npm', '14.0.0'], ['18.x || 20.x', 'npm', '18.0.0'],
  ['>=3.8', 'pep440', '3.8'], ['>=3.8,<4', 'pep440', '3.8'], ['~=3.9', 'pep440', '3.9'], ['==3.11.*', 'pep440', '3.11'], ['^3.10', 'pep440', '3.10'],
  ['~> 3.1', 'ruby', '3.1'], ['>= 3.0, < 4', 'ruby', '3.0'],
  ['^8.1|^8.2', 'composer', '8.1'], ['>=7.4', 'composer', '7.4'], ['~8.2.0', 'composer', '8.2.0'],
])('lowerBound(%s, %s) = %s', (r, f, v) => expect(lowerBound(r, f as RangeFlavor)).toBe(v));
it('upper-bound-only ranges have no lower bound', () => {
  expect(lowerBound('<4', 'pep440')).toBeUndefined();
  expect(lowerBound('*', 'npm')).toBeUndefined();
});

// messages.test.ts (T = '2026-10-19', fixture catalog)
it('red', () => expect(msg('python', '3.8', 'image', 'Dockerfile FROM python:3.8-slim')).toBe(
  'python 3.8 reached end of life on 2024-10-07 (Dockerfile FROM python:3.8-slim). Latest supported: 3.15 (until 2031-10-31).'));
it('yellow', () => expect(msg('postgresql', '14', 'image', 'docker-compose.yml image postgres:14')).toBe(
  'postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker-compose.yml image postgres:14). Latest supported: 18 (until 2030-11-14).'));
it('orange', () => expect(msg('nodejs', '22', 'versionfile', '.nvmrc 22')).toBe(
  'nodejs 22 active support ended on 2025-10-21; security fixes only until 2027-04-30 (.nvmrc 22). Latest supported: 26 (until 2029-04-30).'));
it('range red', () => expect(msg('python', '3.8', 'range', 'pyproject.toml requires-python >=3.8')).toBe(
  'allows python 3.8, which reached end of life on 2024-10-07 (pyproject.toml requires-python >=3.8). Latest supported: 3.15 (until 2031-10-31).'));
it('range orange', () => expect(msg('nodejs', '22', 'range', 'package.json engines.node >=22')).toBe(
  'allows nodejs 22, whose active support ended on 2025-10-21; security fixes only until 2027-04-30 (package.json engines.node >=22). Latest supported: 26 (until 2029-04-30).'));
it('day wording', () => { /* daysUntil 1 → "(in 1 day)", 0 is red so never yellow */ });
it('unknown', () => {
  expect(unknownMessage('python', '9.9', 'Dockerfile FROM python:9.9', true)).toBe('Could not match python 9.9 to an endoflife.date release (Dockerfile FROM python:9.9).');
  expect(unknownMessage('myimage', '1.0', 'Dockerfile FROM myimage:1.0', false)).toBe('myimage is not tracked by endoflife.date (Dockerfile FROM myimage:1.0).');
});
```
`msg(p, c, source, ctx)` is a test helper: it looks up the release, classifies with default tiers on T, and calls `formatMessage` with `latest: latestSupported(product, T)`. Write the `day wording` case as a real assertion using a synthetic release with `eolFrom: '2026-10-20'` → contains `(in 1 day)`.

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/core/test/{matcher,ranges,messages}.test.ts` → FAIL.

- [ ] **Step 3: Implement**

**`matchCycle`** tries, in order:
1. Exact `name` (case-insensitive).
2. Codename: the first word of the release `codename`, case-insensitive, or the `codenames` map.
3. The longest release `name` that equals `version` or is followed in `version` by `.`, `-` or `+`.
4. Floating tags:
   - `latest`/`stable` → `releases[0]`
   - `lts` → the first release with `isLts && !isEol`
   - Otherwise the first release whose name starts with `version + '.'`

**`lowerBound`:**
- **npm:** `semver.minVersion` (returns `undefined` for `*` and for upper-bound-only ranges).
- **Other flavors:** split alternatives on `|`/`||` and clauses on `,` or whitespace. Take each lower-bounding clause (`>=`, `>`, `~=`, `~>`, `^`, `~`, `==`, bare version), strip `.*`, and return the minimum by numeric segment comparison.

**Messages:** use exactly the spec §2 formats.
- **Yellow:** `(in N days)`, singular `(in 1 day)`.
- **Null dates:**
  - Red with `eolFrom` null → `has reached end of life`.
  - Orange with `eoasFrom` null → `active support has ended`.
  - Orange with `eolFrom` null → omit `until …`.
- **Latest supported:** omit `Latest supported: …` when `latest` is undefined; omit `(until …)` when its `eolFrom` is null.

- [ ] **Step 4: Run to verify pass** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(core): cycle matcher, range lower bounds and messages"`

---

### Task 4: Configuration (`.eolrc.toml`) and ignores

**Files:**
- Create: `schema/eolrc.schema.json`, `packages/core/src/config/defaults.ts`, `packages/core/src/config/load.ts`, `packages/core/src/config/ignore.ts`, `packages/core/src/config/append.ts`
- Test: `packages/core/test/config.test.ts`, `packages/core/test/ignore.test.ts`

**Interfaces:**
- Consumes: `TierConfig`, `Severity` (Task 1); `todayIso` (Task 1).
- Produces:
```ts
export interface IgnoreRule { product?: string; cycle?: string; file?: string; until?: string; reason?: string; index: number; line: number }
export interface Config { cacheTtlHours: number; unrecognised: 'off' | 'hint'; include: string[]; exclude: string[]; apiBaseUrl: string; tiers: TierConfig; ignore: IgnoreRule[] }
export const DEFAULT_CONFIG: Config;
export const DEFAULT_SEVERITIES: Record<'red' | 'yellow' | 'orange', Severity>; // { red: 'error', yellow: 'warning', orange: 'information' }
export const SCHEMA_URL = 'https://unpkg.com/eol-scan/schema/eolrc.schema.json';
export interface ConfigWarning { message: string; line: number }
export class ConfigError extends Error { constructor(message: string, public path: string, public line?: number, public column?: number) }
export interface LoadedConfig { config: Config; path?: string; warnings: ConfigWarning[] }
export function parseConfig(text: string, path: string): LoadedConfig;            // throws ConfigError
export function findConfigFile(startDir: string, stopDir?: string): string | undefined; // stopDir default: nearest ancestor containing .git
export function loadConfig(startDir: string, opts?: { path?: string; stopDir?: string }): LoadedConfig; // defaults when no file
export function matchIgnore(item: { product?: string; cycle?: string; file: string }, rules: IgnoreRule[], today: string): IgnoreRule | undefined;
export function appendIgnore(existing: string | undefined, rule: Omit<IgnoreRule, 'index' | 'line'>): string;
```

- [ ] **Step 1: Write `schema/eolrc.schema.json`** (draft 2020-12)

- Every key in spec §6 is covered.
- `additionalProperties: false` at every level.
- `severity` enum `error|warning|information|hint`; `unrecognised` enum `off|hint`.
- `days` integer ≥ 0; `cache_ttl_hours` number > 0.
- Each `ignore` item has `minProperties`, and `anyOf` requires at least one of `product`/`file`. `until` is a string with format `date`.
- The `include` description reads: "Extra globs for YAML files that may contain `image:` keys (e.g. Kubernetes manifests with custom names)."

- [ ] **Step 2: Write failing tests**

```ts
it('defaults when no file', () => expect(loadConfig(tmpDirWithGit()).config).toEqual(DEFAULT_CONFIG));
it('DEFAULT_CONFIG values', () => {
  expect(DEFAULT_CONFIG.cacheTtlHours).toBe(48);
  expect(DEFAULT_CONFIG.tiers).toEqual({ red: { enabled: true, severity: 'error' }, yellow: { enabled: true, severity: 'warning', days: 30 }, orange: { enabled: true, severity: 'information' } });
  expect(DEFAULT_CONFIG.apiBaseUrl).toBe('https://endoflife.date/api/v1');
});
it('parses snake_case TOML and merges over defaults', () => {
  const { config } = parseConfig('cache_ttl_hours = 12\n[tiers.yellow]\ndays = 60\n', '/r/.eolrc.toml');
  expect(config.cacheTtlHours).toBe(12);
  expect(config.tiers.yellow).toEqual({ enabled: true, severity: 'warning', days: 60 });
});
it('converts TOML dates to ISO strings and records ignore lines', () => {
  const text = '\n[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\nreason = "OPS-123"\n\n[[ignore]]\nfile = "legacy/**"\n';
  const { config, warnings } = parseConfig(text, '/r/.eolrc.toml');
  expect(config.ignore[0]).toMatchObject({ product: 'python', cycle: '3.9', until: '2027-01-31', reason: 'OPS-123', index: 0, line: 1 });
  expect(config.ignore[1]).toMatchObject({ file: 'legacy/**', index: 1, line: 7 });
  expect(warnings).toEqual([{ line: 7, message: 'Ignore entry has no `until` or `reason`; add them so the suppression is reviewed.' }]);
});
it('TOML syntax error carries position', () => {
  expect(() => parseConfig('cache_ttl_hours = \n', '/r/.eolrc.toml')).toThrow(expect.objectContaining({ name: 'ConfigError', line: 0 }));
});
it('schema error names the key', () => {
  expect(() => parseConfig('[tiers.red]\nseverity = "fatal"\n', '/r/.eolrc.toml')).toThrow(/tiers\.red\.severity/);
});
it('finds config walking up to git root', () => { /* create root/.git, root/.eolrc.toml, root/a/b; expect findConfigFile(root/a/b) === root/.eolrc.toml; and a .eolrc.toml above root is NOT found */ });

// ignore.test.ts
const rules = parseConfig('[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\n[[ignore]]\nfile = "legacy/**"\n', 'x').config.ignore;
it('matches product+cycle before expiry', () => expect(matchIgnore({ product: 'python', cycle: '3.9', file: 'Dockerfile' }, rules, '2026-10-19')?.index).toBe(0));
it('expired until no longer matches', () => expect(matchIgnore({ product: 'python', cycle: '3.9', file: 'Dockerfile' }, rules, '2027-02-01')).toBeUndefined());
it('all given selectors must match', () => expect(matchIgnore({ product: 'python', cycle: '3.8', file: 'Dockerfile' }, rules, '2026-10-19')).toBeUndefined());
it('matchIgnore normalises separators', () => expect(matchIgnore({ file: 'legacy\\svc\\Dockerfile' }, rules, '2026-10-19')?.index).toBe(1));
it('appendIgnore creates file with schema header', () => {
  expect(appendIgnore(undefined, { product: 'python', cycle: '3.9', until: '2027-01-31', reason: 'OPS-1' })).toBe(
    '#:schema https://unpkg.com/eol-scan/schema/eolrc.schema.json\n\n[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\nreason = "OPS-1"\n');
});
it('appendIgnore preserves existing text and comments', () => {
  const out = appendIgnore('# team config\ncache_ttl_hours = 24', { product: 'nodejs' });
  expect(out).toBe('# team config\ncache_ttl_hours = 24\n\n[[ignore]]\nproduct = "nodejs"\n');
  expect(() => parseConfig(out, 'x')).not.toThrow();
});
```

- [ ] **Step 3: Run to verify fail** — `npx vitest run packages/core/test/config.test.ts packages/core/test/ignore.test.ts` → FAIL.

- [ ] **Step 4: Implement**

- **Parsing:** `smol-toml` `parse`. Map `TomlError.line`/`column` (1-based) to 0-based.
- **Dates:** convert `TomlDate` values to `toISOString().slice(0, 10)`.
- **Validation:** validate the snake_case object with ajv (`ajv-formats` for `date`). Report the first error as `ConfigError("<instancePath as dotted key>: <message>")`.
- **Merging:** convert to camelCase and deep-merge over `DEFAULT_CONFIG`.
- **Ignore line numbers:** found by scanning lines for `/^\s*\[\[ignore\]\]/` in order.
- **File matching:** `matchIgnore` uses `picomatch` with `file` normalised to `/`.
- **Appending:** `appendIgnore` emits string values with `JSON.stringify` and `until` as a bare TOML date.

- [ ] **Step 5: Run to verify pass** — Expected: PASS.

- [ ] **Step 6: Commit** — `git commit -m "feat(core): .eolrc.toml loading, schema validation and ignores"`

---

### Task 5: Trust store and HTTP dispatcher

**Files:**
- Create: `packages/core/src/net/tls.ts`, `packages/core/src/net/http.ts`
- Test: `packages/core/test/tls.test.ts`, `packages/core/test/http.test.ts`, `packages/core/test/fixtures/tls/` (generated in test setup)

**Interfaces:**
- Produces:
```ts
// tls.ts
export const LINUX_BUNDLE_PATHS = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];
export interface TrustSource { kind: 'system' | 'linux-bundle' | 'bundled' | 'SSL_CERT_FILE' | 'SSL_CERT_DIR'; path?: string; count: number }
export interface CaBundle { ca: string[]; sources: TrustSource[]; warnings: string[] }
export interface CaDeps { env: Record<string, string | undefined>; platform: NodeJS.Platform; systemCerts(): string[]; bundledCerts(): string[]; readFile(p: string): string; readDir(p: string): string[]; exists(p: string): boolean }
export class CaError extends Error {}
export function splitPem(text: string): string[];
export function buildCaBundle(deps?: Partial<CaDeps>): CaBundle;
// http.ts
export interface FetchResponse { status: number; headers: { get(name: string): string | null }; text(): Promise<string> }
export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<FetchResponse>;
export function createFetch(ca: string[], env: Record<string, string | undefined>): FetchLike;
export function describeNetworkError(err: unknown): string;
```

- [ ] **Step 1: Write failing tests**

```ts
// tls.test.ts — all deps injected; PEM_A/PEM_B/PEM_C are short fake "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----" blocks
it('system store is the default source', () => {
  const b = buildCaBundle({ env: {}, systemCerts: () => [PEM_A, PEM_B], bundledCerts: () => [PEM_C] });
  expect(b.ca).toEqual([PEM_A, PEM_B]);
  expect(b.sources).toEqual([{ kind: 'system', count: 2 }]);
});
it('empty system store falls back to first existing linux bundle', () => {
  const b = buildCaBundle({ env: {}, platform: 'linux', systemCerts: () => [], exists: p => p === '/etc/pki/tls/certs/ca-bundle.crt', readFile: () => PEM_A + '\n' + PEM_B });
  expect(b.sources).toEqual([{ kind: 'linux-bundle', path: '/etc/pki/tls/certs/ca-bundle.crt', count: 2 }]);
});
it('falls back to bundled roots with a warning', () => {
  const b = buildCaBundle({ env: {}, platform: 'darwin', systemCerts: () => [], bundledCerts: () => [PEM_C], exists: () => false });
  expect(b.ca).toEqual([PEM_C]);
  expect(b.warnings).toEqual(['System trust store unavailable; using Node.js bundled root certificates.']);
});
it('SSL_CERT_FILE and SSL_CERT_DIR are added to the system store', () => {
  const files: Record<string, string> = { '/c/extra.pem': PEM_B, '/d1/a.crt': PEM_C, '/d1/b.0': PEM_D, '/d1/readme.txt': 'x' };
  const b = buildCaBundle({ env: { SSL_CERT_FILE: '/c/extra.pem', SSL_CERT_DIR: '/d1:/missing' }, platform: 'linux',
    systemCerts: () => [PEM_A], exists: p => p in files || p === '/d1', readFile: p => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; },
    readDir: p => { if (p !== '/d1') throw new Error('ENOENT'); return ['a.crt', 'b.0', 'readme.txt']; } });
  expect(b.ca).toEqual([PEM_A, PEM_B, PEM_C, PEM_D]);
  expect(b.sources.map(s => s.kind)).toEqual(['system', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);
  expect(b.warnings).toContain('SSL_CERT_DIR entry /missing could not be read; skipped.');
});
it('missing SSL_CERT_FILE is a hard error', () => {
  expect(() => buildCaBundle({ env: { SSL_CERT_FILE: '/nope.pem' }, systemCerts: () => [PEM_A], readFile: () => { throw new Error('ENOENT'); } })).toThrow(CaError);
});
it('SSL_CERT_FILE without any PEM block is a hard error', () => {
  expect(() => buildCaBundle({ env: { SSL_CERT_FILE: '/x.pem' }, systemCerts: () => [PEM_A], readFile: () => 'garbage' })).toThrow(/SSL_CERT_FILE/);
});
it('uses ; as SSL_CERT_DIR separator on win32', () => { /* SSL_CERT_DIR 'C:\\a;C:\\b' → readDir called with both */ });

// http.test.ts — real local HTTPS server with a throwaway CA generated in beforeAll via `openssl` (skip suite if openssl missing)
it('fails against a private CA with only public roots', async () => {
  const f = createFetch([...tls.rootCertificates], {});
  await expect(f(`https://localhost:${port}/`, { headers: {} })).rejects.toThrow();
});
it('succeeds when the private CA is in the bundle', async () => {
  const f = createFetch([...tls.rootCertificates, testCaPem], {});
  expect((await f(`https://localhost:${port}/`, { headers: {} })).status).toBe(200);
});
it('routes through HTTPS_PROXY and honours NO_PROXY', async () => { /* local CONNECT proxy counts connections: with HTTPS_PROXY set → 1; with NO_PROXY=localhost → 0 */ });
it('describeNetworkError adds certificate hint', () => {
  expect(describeNetworkError(Object.assign(new Error('x'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })))
    .toBe('UNABLE_TO_GET_ISSUER_CERT_LOCALLY: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR.');
});
```

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/core/test/tls.test.ts packages/core/test/http.test.ts` → FAIL.

- [ ] **Step 3: Implement**

**`buildCaBundle`**
- Default `systemCerts`: `typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : []`.
- Default `bundledCerts`: `[...tls.rootCertificates]`.
- `SSL_CERT_DIR` accepts files matching `/\.(pem|crt|cer)$|\.\d+$/`.
- Remove duplicate certificates from the bundle (exact string match).
- Warning messages, verbatim:
  - Unreadable directory: `SSL_CERT_DIR entry <dir> could not be read; skipped.`
  - Unreadable file: `SSL_CERT_DIR file <path> could not be read; skipped.`
  - Bad `SSL_CERT_FILE`: `CaError('SSL_CERT_FILE <path> could not be read or contains no PEM certificates.')`

**`createFetch`**
- Returns undici `fetch` with `dispatcher: new EnvHttpProxyAgent({ connect: { ca }, requestTls: { ca }, proxyTls: { ca } })`.
- Proxy settings are passed explicitly from `env` (`HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`, `NO_PROXY`/`no_proxy`).

**`describeNetworkError`**
- Hint codes: `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `CERT_HAS_EXPIRED`.
- Read `err.code`, or `err.cause.code`.
- Any other error → `String(err.message)`.

- [ ] **Step 4: Run to verify pass** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(core): system trust store CA bundle with SSL_CERT_FILE/DIR and proxy-aware fetch"`

---

### Task 6: Catalog cache

**Files:**
- Create: `packages/core/src/net/cache.ts`
- Test: `packages/core/test/cache.test.ts`

**Interfaces:**
- Consumes: `FetchLike` (Task 5), `RawCatalogFile` (Task 1).
- Produces:
```ts
export interface CatalogLoad { raw: RawCatalogFile; fetchedAt: string; stale: boolean; warning?: string }
export class CatalogUnavailableError extends Error {}
export interface LoadCatalogOptions { dir: string; ttlHours: number; apiBaseUrl: string; fetch: FetchLike; now: () => Date; offline?: boolean; refresh?: boolean }
export function defaultCacheDir(env: Record<string, string | undefined>, platform: NodeJS.Platform, home: string): string;
export function loadCatalog(opts: LoadCatalogOptions): Promise<CatalogLoad>;
```

- [ ] **Step 1: Write failing tests**

```ts
// fake fetch records calls; RAW is a tiny valid RawCatalogFile with schema_version '1.2.1'
it('first load fetches and writes catalog.json + meta.json', async () => {
  const r = await loadCatalog(opts({ fetch: fake(200, RAW, { etag: '"e1"' }) }));
  expect(r.stale).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))).toMatchObject({ etag: '"e1"', apiBaseUrl: 'https://endoflife.date/api/v1', schemaVersion: '1.2.1' });
  expect(calls[0].url).toBe('https://endoflife.date/api/v1/products/full');
});
it('within TTL does not hit the network', async () => { /* load at t0, load at t0+47h → calls.length === 1 */ });
it('after TTL sends If-None-Match and 304 refreshes fetchedAt', async () => { /* t0+49h → calls[1].headers['If-None-Match'] === '"e1"'; fetchedAt updated; raw unchanged */ });
it('refresh: true bypasses TTL', async () => {});
it('stale-if-error', async () => {
  // seeded cache fetched 5 days ago; fetch rejects
  const r = await loadCatalog(opts({ fetch: failing(), now: () => addDays(t0, 5) }));
  expect(r.stale).toBe(true);
  expect(r.warning).toMatch(/^endoflife\.date data is 5 days old \(refresh failed: /);
});
it('no cache and network failure throws CatalogUnavailableError', async () => {});
it('offline never fetches; offline with no cache throws', async () => {});
it('different apiBaseUrl invalidates cache', async () => {});
it('unknown schema major warns but loads', async () => { /* schema_version '2.0.0' → warning 'Unexpected endoflife.date schema version 2.0.0; results may be incomplete.' */ });
it('writes atomically', async () => { /* two concurrent loadCatalog with refresh → catalog.json parses as JSON; no *.tmp files left */ });
it.each([
  [{ EOL_SCAN_CACHE_DIR: '/x' }, 'linux', '/x'], [{ XDG_CACHE_HOME: '/xdg' }, 'linux', '/xdg/eol-scan'], [{}, 'linux', '/h/.cache/eol-scan'],
  [{}, 'darwin', '/h/Library/Caches/eol-scan'], [{ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\L\\eol-scan'],
])('defaultCacheDir %o %s', (env, plat, out) => expect(defaultCacheDir(env, plat as NodeJS.Platform, '/h')).toBe(out));
```

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/core/test/cache.test.ts` → FAIL.

- [ ] **Step 3: Implement `loadCatalog`**

- Write to `<file>.<pid>.<random>.tmp`, then `rename`.
- `meta.json`: `{ etag, fetchedAt, schemaVersion, apiBaseUrl }`.
- Non-200/304 status counts as a failure.
- The stale warning includes `describeNetworkError(err)` or `HTTP <status>`.

- [ ] **Step 4: Run to verify pass** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(core): on-disk catalog cache with ETag, TTL and stale-if-error"`

---

### Task 7: Detector framework, position helpers, version-file detectors

**Files:**
- Create: `packages/core/src/detectors/types.ts`, `packages/core/src/detectors/util/position.ts`, `packages/core/src/detectors/version-files.ts`, `packages/core/src/detectors/index.ts`
- Test: `packages/core/test/detectors/version-files.test.ts`, `packages/core/test/detectors/examples.test.ts`

**Interfaces:**
- Consumes: `Range`, `Source`, `Ecosystem` (Task 1); `lowerBound` (Task 3).
- Produces:
```ts
// detectors/types.ts
export interface SourceFile { path: string; text: string }
export interface DetectContext { readFile(relPath: string): string | undefined }
export interface Finding {
  detector: string; ecosystem: Ecosystem; name: string; product?: string;
  version?: string; rawVersion: string; source: Source;
  file: string; range: Range; context: string;
  anchor?: { file: string; range: Range };
  optional?: boolean; // drop silently when the product is not tracked (library dependencies)
}
export interface Detector { id: string; globs: string[]; examples: string[]; detect(file: SourceFile, ctx: DetectContext): Finding[] }
// util/position.ts
export function rangeAt(text: string, startOffset: number, endOffset: number): Range; // \r\n-aware
export function findOnLine(text: string, line: number, needle: string, from?: number): Range | undefined;
// detectors/index.ts
export const allDetectors: Detector[]; // later tasks append to this list
```
- Detector ids added by this task: `nvmrc`, `python-version`, `ruby-version`, `java-version`, `tool-versions`, `mise`, `sdkmanrc`, `rust-toolchain`, `global-json`, `go-mod`. Each emits `ecosystem: 'runtime'`, `source: 'versionfile'`.

- [ ] **Step 1: Write failing tests**

```ts
const run = (path: string, text: string) => allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));
it.each([
  ['.nvmrc', 'v18.19.0\n', 'nodejs', '18.19.0', '.nvmrc v18.19.0'],
  ['.nvmrc', 'lts/iron\n', 'nodejs', '20', '.nvmrc lts/iron'],          // lts/<codename> → map: argon 4, boron 6, carbon 8, dubnium 10, erbium 12, fermium 14, gallium 16, hydrogen 18, iron 20, jod 22, krypton 24
  ['.node-version', '20\n', 'nodejs', '20', '.node-version 20'],
  ['.python-version', '3.8.18\n', 'python', '3.8.18', '.python-version 3.8.18'],
  ['.ruby-version', 'ruby-3.1.4\n', 'ruby', '3.1.4', '.ruby-version ruby-3.1.4'],
  ['.java-version', '17\n', 'eclipse-temurin', '17', '.java-version 17'],
  ['rust-toolchain', '1.70.0\n', 'rust', '1.70.0', 'rust-toolchain 1.70.0'],
  ['rust-toolchain.toml', '[toolchain]\nchannel = "1.70"\n', 'rust', '1.70', 'rust-toolchain.toml channel 1.70'],
  ['global.json', '{ "sdk": { "version": "6.0.400" } }', 'dotnet', '6.0.400', 'global.json sdk.version 6.0.400'],
  ['go.mod', 'module x\n\ngo 1.21\n', 'go', '1.21', 'go.mod go 1.21'],
])('%s', (path, text, product, version, context) => {
  expect(run(path, text)).toEqual([expect.objectContaining({ product, version, context, source: 'versionfile' })]);
});
it('.tool-versions emits one finding per tool with exact ranges', () => {
  const f = run('.tool-versions', 'nodejs 18.19.0\npython 3.8.18 3.12.1\nterraform 1.5.7\n');
  expect(f.map(x => [x.product, x.version, x.range.start.line, x.range.start.character])).toEqual([
    ['nodejs', '18.19.0', 0, 7], ['python', '3.8.18', 1, 7], ['terraform', '1.5.7', 2, 10]]); // first version per tool only
});
it('mise.toml [tools]', () => expect(run('mise.toml', '[tools]\nnode = "20"\npython = ["3.11", "3.12"]\n').map(x => [x.product, x.version])).toEqual([['nodejs', '20'], ['python', '3.11']]));
it('.sdkmanrc vendor suffix maps product', () => expect(run('.sdkmanrc', 'java=17.0.9-tem\n')[0]).toMatchObject({ product: 'eclipse-temurin', version: '17.0.9' }));
it('go.mod toolchain line also emitted', () => expect(run('go.mod', 'module x\ngo 1.21\ntoolchain go1.22.3\n').map(x => x.version)).toEqual(['1.21', '1.22.3']));
it('version-files CRLF', () => {
  const [f] = run('.python-version', '3.8.18\r\n');
  expect(f.range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 6 } });
  const [g] = run('go.mod', 'module x\r\n\r\ngo 1.21\r\n');
  expect(g.range).toEqual({ start: { line: 2, character: 3 }, end: { line: 2, character: 7 } });
});
it('comments and blanks ignored', () => expect(run('.tool-versions', '# pinned\n\nnodejs 20\n')).toHaveLength(1));

// examples.test.ts — runs over allDetectors, so it keeps guarding every later task
it.each(allDetectors.map(d => [d.id, d] as const))('%s examples match its own globs', (_id, d) => {
  expect(d.examples.length).toBeGreaterThan(0);
  for (const e of d.examples) expect(picomatch.isMatch(e, d.globs, { dot: true })).toBe(true);
});
```

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/core/test/detectors` → FAIL.

- [ ] **Step 3: Implement**

- Globs are rooted with `**/` (e.g. `**/.nvmrc`).
- Node `lts/<codename>` map as in the test comment.
- `.ruby-version` strips a leading `ruby-`.
- `.sdkmanrc` / `.tool-versions` `java` entries map their vendor suffix through `aliases.json` `javaVendors`; default `eclipse-temurin`.
- `.tool-versions` / `mise.toml` tool names map through `aliases.json` `runtime`.
- Unknown tool names emit `product: undefined`, `name: <tool>`, `optional: true`.
- `rust-toolchain` channels `stable`/`nightly`/`beta` emit no finding.

- [ ] **Step 4: Run to verify pass** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(core): detector framework and version-file detectors"`

---

### Task 8: Scan engine — file collection, resolution, ignores, inventory

**Files:**
- Create: `packages/core/src/engine/collect.ts`, `packages/core/src/engine/resolve.ts`, `packages/core/src/engine/inline-ignore.ts`, `packages/core/src/engine/scan.ts`, `packages/core/src/protocol.ts`
- Test: `packages/core/test/engine/scan.test.ts`, `packages/core/test/engine/inline-ignore.test.ts`, fixtures under `packages/core/test/fixtures/repos/`

**Interfaces:**
- Consumes: `Detector`, `Finding` (Task 7); `Catalog` (Task 2); `matchCycle`, `formatMessage`, `latestSupported`, `unknownMessage` (Task 3); `Config`, `matchIgnore` (Task 4); `classify` (Task 1).
- Produces (`engine/*`):
```ts
export interface InventoryItem {
  id: string;                        // `${anchorFile}:${anchorRange.start.line}:${product ?? name}:${version ?? rawVersion}`
  detector: string; ecosystem: Ecosystem; name: string; rawVersion: string; version?: string; source: Source; context: string;
  file: string; range: Range; anchorFile: string; anchorRange: Range;   // anchor defaults to file/range
  product?: string; productLabel?: string; cycle?: string; releaseDate?: string; latestPatch?: string;
  tier: Tier; kind?: 'eol' | 'eoas'; date?: string; daysUntil?: number;
  message: string; link?: string;                                       // https://endoflife.date/<product>
  latest?: { cycle: string; eolFrom: string | null };
  ignoredBy?: { kind: 'config'; index: number; line: number; hasReason: boolean } | { kind: 'inline' };
}
export interface ScanError { file: string; message: string }
export interface ScanResult { items: InventoryItem[]; errors: ScanError[] }
export interface ScanOptions { root: string; files?: string[]; config: Config; catalog: Catalog; today: string; detectors?: Detector[] }
export function collectFiles(root: string, detectors: Detector[], config: Config, files?: string[]): Promise<{ path: string; detectors: Detector[] }[]>;
export function resolvePrecedence(findings: Finding[]): Finding[];
export function hasInlineIgnore(text: string, line: number): boolean;
export function scan(opts: ScanOptions): Promise<ScanResult>;
```
- Produces (`protocol.ts`, dependency-free, shared with LSP + VS Code):
```ts
export const INVENTORY_REQUEST = 'eol/inventory';
export const INVENTORY_CHANGED = 'eol/inventoryChanged';
export const SERVER_COMMANDS = { refresh: 'eol.server.refresh', rescan: 'eol.server.rescan', addIgnore: 'eol.server.addIgnore', openUrl: 'eol.server.openUrl' } as const;
export interface InventoryPayload { folders: { uri: string; name: string; configPath?: string; items: InventoryItem[]; errors: ScanError[] }[]; catalog: { fetchedAt?: string; stale: boolean; error?: string; warning?: string } }
export interface AddIgnoreArgs { folderUri: string; product?: string; cycle?: string; file?: string; until?: string; reason?: string }
export interface DisplaySettings { severity?: Partial<Record<'red' | 'yellow' | 'orange', Severity>>; offline?: boolean }
export interface DiagnosticData { itemId: string; folderUri: string; product?: string; cycle?: string; tier: Tier; link?: string; file: string }
```

- [ ] **Step 1: Write failing tests**

These use the fixture catalog, `today = '2026-10-19'`, and real fixture repos on disk.

```ts
it('end-to-end on a fixture repo', async () => {
  // repos/basic: .nvmrc "16", .python-version "3.13", node_modules/x/.nvmrc "12"
  const r = await scan({ root: repo('basic'), config: DEFAULT_CONFIG, catalog: cat, today: T });
  expect(r.items.map(i => [i.file, i.product, i.cycle, i.tier])).toEqual([
    ['.nvmrc', 'nodejs', '16', 'red'], ['.python-version', 'python', '3.13', 'orange']]);   // node_modules excluded
  expect(r.items[0].link).toBe('https://endoflife.date/nodejs');
  expect(r.items[0].latestPatch).toBe('16.20.2');
});
it('precedence: version file beats range in the same directory', async () => {
  const fake = fakeDetectors([
    { file: 'package.json', product: 'nodejs', version: '14.0.0', source: 'range' },
    { file: '.nvmrc', product: 'nodejs', version: '22', source: 'versionfile' }]);
  expect((await scan({ ...base, detectors: fake })).items.map(i => i.file)).toEqual(['.nvmrc']);
});
it('precedence: lock beats versionfile; image findings always kept', async () => {});
it('precedence is per directory', async () => {
  const fake = fakeDetectors([
    { file: '.nvmrc', product: 'nodejs', version: '22', source: 'versionfile' },
    { file: 'packages/api/package.json', product: 'nodejs', version: '16.0.0', source: 'range' }]);
  expect((await scan({ ...base, detectors: fake })).items.map(i => [i.file, i.tier])).toEqual([['.nvmrc', 'orange'], ['packages/api/package.json', 'red']]);
});
it('optional findings for untracked products are dropped; non-optional become unknown', async () => {
  const fake = fakeDetectors([
    { file: 'package-lock.json', ecosystem: 'npm', name: 'left-pad', version: '1.3.0', source: 'lock', optional: true },
    { file: 'Dockerfile', ecosystem: 'docker', name: 'myco/app', version: '1.0', source: 'image' }]);
  const r = await scan({ ...base, detectors: fake });
  expect(r.items.map(i => [i.name, i.tier])).toEqual([['myco/app', 'unknown']]);
  expect(r.items[0].message).toBe('myco/app is not tracked by endoflife.date (ctx).');
});
it('detector failure is isolated', async () => {
  const boom: Detector = { id: 'boom', globs: ['**/bad.yml'], examples: ['bad.yml'], detect: () => { throw new Error('bad yaml at 3:1'); } };
  const r = await scan({ root: repo('mixed'), config: DEFAULT_CONFIG, catalog: cat, today: T, detectors: [...allDetectors, boom] });
  expect(r.errors).toEqual([{ file: 'bad.yml', message: 'bad yaml at 3:1' }]);
  expect(r.items.length).toBeGreaterThan(0);
});
it('config ignore marks item, keeps it in inventory', async () => {
  const config = parseConfig('[[ignore]]\nproduct = "nodejs"\ncycle = "16"\nreason = "x"\nuntil = 2027-01-01\n', 'x').config;
  const r = await scan({ root: repo('basic'), config, catalog: cat, today: T });
  expect(r.items[0].ignoredBy).toEqual({ kind: 'config', index: 0, line: 0, hasReason: true });
});
it('files option restricts scan and skips files no detector handles', async () => {
  const r = await scan({ root: repo('basic'), files: ['.nvmrc', 'README.md'], config: DEFAULT_CONFIG, catalog: cat, today: T });
  expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
});
it('exclude globs from config apply', async () => {});
it('items sorted by anchorFile then line', async () => {});

// inline-ignore.test.ts
it.each([
  ['FROM python:3.8 # eol-ignore', 0, true], ['# eol-ignore\nFROM python:3.8', 1, true], ['// eol-ignore\n"node": ">=16"', 1, true],
  ['<!-- eol-ignore -->\n<TargetFramework>net6.0</TargetFramework>', 1, true], ['FROM python:3.8', 0, false], ['# eol-ignore\n\nFROM x', 2, false],
])('hasInlineIgnore(%j, %i) = %s', (text, line, out) => expect(hasInlineIgnore(text, line)).toBe(out));
```
`fakeDetectors(rows)` is a test helper returning one `Detector` that emits the rows (with default `name`/`range`/`context: 'ctx'`) for any file in a temp dir containing those paths.

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/core/test/engine` → FAIL.

- [ ] **Step 3: Implement**

**`collectFiles`**
- `tinyglobby` with the union of detector globs (+ `config.include` for the `yaml-images` detector id, which Task 13 adds).
- `ignore`: default excludes + `config.exclude`; `dot: true`.
- With `files`: normalise them to root-relative POSIX and keep those matching at least one detector glob (picomatch).

**`resolvePrecedence`**
- Group by `(product ?? ecosystem:name) + dirname(file)`.
- Rank only `lock` (3) > `versionfile` (2) > `range` (1); keep only the top-ranked source in each group.
- Keep every finding with another source.

**`scan` pipeline**
1. For each file, read it, run its detectors in try/catch, and push errors to `errors`.
2. Resolve each product: `product` if set, else `catalog.resolve(ecosystem, name)`. Drop `optional` findings whose product is unresolved.
3. Run `resolvePrecedence`.
4. Match: `matchCycle(product, version, catalog.codenames(product))`.
5. `classify` the cycle.
6. Build the message, or the unknown message when no product, version or cycle.
7. Apply ignores: inline first, by reading the anchor file text, then `matchIgnore` with `file: anchorFile`.
8. Sort.

- [ ] **Step 4: Run to verify pass** — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "feat(core): scan engine with precedence, ignores and inventory"`

---

## Phase 2 — CLI and pre-commit

### Task 9: `eol-scan` CLI with table and JSON output

**Files:**
- Create: `packages/cli/package.json`, `packages/cli/tsconfig.json`, `packages/cli/src/run.ts`, `packages/cli/src/scan-main.ts`, `packages/cli/src/format/table.ts`, `packages/cli/src/format/json.ts`, `packages/cli/build.mjs`
- Test: `packages/cli/test/helpers.ts`, `packages/cli/test/run.test.ts`, `packages/cli/test/table.test.ts`
- Fixtures (in `packages/core/test/fixtures/repos/`): `orange-only` (`.python-version` = `3.13`), `bad-config` (`.nvmrc` = `16`, `.eolrc.toml` = `cache_ttl_hours = \n`), plus `basic` from Task 8

**Interfaces:**
- Consumes: `scan`, `loadConfig`, `loadCatalog`, `defaultCacheDir`, `buildCaBundle`, `createFetch`, `buildCatalog`, `todayIso`, `ConfigError`, `CaError`, `CatalogUnavailableError` (core).
- Produces:
```ts
export interface CliIo { stdout(s: string): void; stderr(s: string): void; isTTY: boolean; env: Record<string, string | undefined>; cwd: string; now(): Date }
export interface CliDeps { loadCatalog?: typeof loadCatalog }
export function runCli(argv: string[], io: CliIo, deps?: CliDeps): Promise<number>; // exit code
export function formatTable(result: ScanResult, opts: { color: boolean; catalogWarning?: string }): string;
export function formatJson(result: ScanResult, meta: { fetchedAt: string; stale: boolean }): string;
export const TIER_RANK: Record<'orange' | 'yellow' | 'red', number> = { orange: 1, yellow: 2, red: 3 };
```

- [ ] **Step 1: Write failing tests**

These inject a `loadCatalog` stub returning the fixture catalog, and use `--today 2026-10-19`.

`helpers.ts` exports:
- `cli(argv)`: runs `runCli` with a captured `CliIo`, `isTTY: false` and the stub.
- `out()` / `err()`: return the captured text.
- `repo(name)`: resolves a fixture repo.
- `sampleResult`: a hand-built `ScanResult` with red nodejs 16 at `.nvmrc:1`, yellow postgresql 14 at `docker-compose.yml:3`, orange python 3.13 at `.python-version:1`, one ignored item and one unknown item.

Task 10 reuses these.

```ts
it('report-only by default: exit 0 even with red findings', async () => expect(await cli(['--today', '2026-10-19', repo('basic')])).toBe(0));
it.each([['red', 1], ['yellow', 1], ['orange', 1], ['none', 0]])('--fail-on=%s on red+orange repo → %i', async (lvl, code) =>
  expect(await cli(['--today', '2026-10-19', `--fail-on=${lvl}`, repo('basic')])).toBe(code));
it('--fail-on=yellow ignores orange-only repo', async () => expect(await cli(['--today', '2026-10-19', '--fail-on=yellow', repo('orange-only')])).toBe(0));
it('ignored items never fail the run', async () => {});
it('config error → exit 2 with position', async () => {
  expect(await cli([repo('bad-config')])).toBe(2);
  expect(err()).toMatch(/\.eolrc\.toml:1:\d+/);
});
it('catalog unavailable → exit 2 with hint', async () => {});
it('bad SSL_CERT_FILE → exit 2', async () => {});
it('json format is versioned', async () => {
  await cli(['--today', '2026-10-19', '--format', 'json', repo('basic')]);
  const j = JSON.parse(out());
  expect(j.version).toBe(1);
  expect(j.items[0]).toMatchObject({ file: '.nvmrc', product: 'nodejs', cycle: '16', tier: 'red' });
});
it('--output writes file instead of stdout', async () => {});
it('passing file paths scans only those (pre-commit mode)', async () => {});
it('--debug-tls prints trust sources to stderr', async () => {
  await cli(['--debug-tls', '--offline', repo('basic')]);
  expect(err()).toMatch(/^trust: system \(\d+ certificates\)$/m);
});

// table.test.ts
it('groups by tier in urgency order with summary line and no colour when not a TTY', () => {
  expect(formatTable(sampleResult, { color: false })).toMatchInlineSnapshot();
});
```
After the first green run, fill `toMatchInlineSnapshot()` by running with `-u`. Then check that the snapshot has:
- headers `End of life (n)`, `Expiring soon (n)`, `Active support ended (n)`
- rows `  <anchorFile>:<line+1>  <message>`
- a final line `n end of life · n expiring soon · n active support ended · n ignored (n without reason)`
- an `Unrecognised (n)` section only when `config.unrecognised === 'hint'`

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/cli` → FAIL.

- [ ] **Step 3: Implement**

**Package and build**
- `package.json`: `"name": "eol-scan"`, `"bin": { "eol-scan": "dist/eol-scan.js", "eol-lsp": "dist/eol-lsp.js" }`, `"files": ["dist", "schema"]`.
- `prepack` copies `../../schema` into `schema/`.
- dependencies: `undici`, `commander`, `picocolors`, `vscode-languageserver` (core is bundled, not a runtime dep).
- `build.mjs`: esbuild, platform node, format esm, bundling `src/scan-main.ts` → `dist/eol-scan.js` with a `#!/usr/bin/env node` banner.

**Arguments (commander):** `[paths...]`, `--fail-on <level>` (default `none`), `--format <fmt>` (default `table`), `--output <file>`, `--offline`, `--refresh`, `--config <path>`, `--today <date>`, `--debug-tls`, `--version`.

**Paths**
- Root = the git root of `cwd` (else `cwd`).
- Paths that are directories become scan roots; file paths become `files`.

**Output and exit codes**
- Colour when `isTTY && !env.NO_COLOR`.
- Error output is `eol-scan: <message>` on stderr, exit code 2.
- Catalog warnings go to stderr, prefixed `eol-scan: warning: `.
- `scan-main.ts` wires `process` into `runCli` and calls `process.exit(code)`.

- [ ] **Step 4: Run to verify pass** — Expected: PASS. Then `node packages/cli/build.mjs && node packages/cli/dist/eol-scan.js --today 2026-10-19 packages/core/test/fixtures/repos/basic` prints the table, using the live API.

- [ ] **Step 5: Commit** — `git commit -m "feat(cli): eol-scan with table/json output and exit codes"`

---

### Task 10: SARIF output

**Files:**
- Create: `packages/cli/src/format/sarif.ts`
- Modify: `packages/cli/src/run.ts` (wire `--format sarif`)
- Test: `packages/cli/test/sarif.test.ts`

**Interfaces:**
- Produces: `formatSarif(result: ScanResult, opts: { toolVersion: string; severities: Record<'red' | 'yellow' | 'orange', Severity> }): object`

- [ ] **Step 1: Write failing tests**

```ts
const s = formatSarif(sampleResult, { toolVersion: '0.1.0', severities: DEFAULT_SEVERITIES }) as any;
it('is SARIF 2.1.0', () => { expect(s.version).toBe('2.1.0'); expect(s.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json'); });
it('declares three rules', () => expect(s.runs[0].tool.driver.rules.map((r: any) => r.id)).toEqual(['EOL001', 'EOL002', 'EOL003']));
it('maps severity to level', () => expect(s.runs[0].results.map((r: any) => [r.ruleId, r.level])).toEqual([['EOL001', 'error'], ['EOL003', 'warning'], ['EOL002', 'note']]));
it('uses 1-based regions on the anchor', () => expect(s.runs[0].results[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: '.nvmrc' }, region: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 3 } }));
it('excludes ignored and unknown items', () => {});
it('validates against the SARIF schema', () => { /* ajv with vendored test/fixtures/sarif-2.1.0.json */ });
```
Severity → level mapping: `error→error`, `warning→warning`, `information→note`, `hint→note`.

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/cli/test/sarif.test.ts` → FAIL.
- [ ] **Step 3: Implement `formatSarif`** and the `--format sarif` branch.
- [ ] **Step 4: Run to verify pass** — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(cli): SARIF 2.1.0 output"`

---

### Task 11: Pre-commit hook definition and documentation

**Files:**
- Create: `.pre-commit-hooks.yaml`, `docs/pre-commit.md`, `README.md`
- Test: `packages/cli/test/hook.test.ts`

**Interfaces:**
- Consumes: `allDetectors` (each detector's `examples`).

- [ ] **Step 1: Write failing test**

```ts
const hook = YAML.parse(readFileSync('.pre-commit-hooks.yaml', 'utf8'))[0];
it('hook definition', () => expect(hook).toMatchObject({ id: 'eol-scan', name: 'End-of-life scan', entry: 'eol-scan', language: 'node', require_serial: true }));
it.each(allDetectors.flatMap(d => d.examples.map(e => [d.id, e])))('%s example %s matches hook files regex', (_id, ex) =>
  expect(new RegExp(hook.files).test(ex)).toBe(true));
it('does not match unrelated files', () => { for (const f of ['src/index.ts', 'README.md', 'image.png']) expect(new RegExp(hook.files).test(f)).toBe(false); });
```
The `it.each` covers detectors added in later tasks too: whenever a detector is added, it fails until the regex is extended. That is intended.

- [ ] **Step 2: Run to verify fail** → FAIL (file missing).

- [ ] **Step 3: Write `.pre-commit-hooks.yaml`** with a Python-flavoured `files` regex covering the current detectors' examples.

- [ ] **Step 4: Write `docs/pre-commit.md`** with exactly these sections, each with a copy-paste snippet:

1. Quick start (report only, staged files): the `.pre-commit-config.yaml` with `repo: <this repo URL>`, `rev: v0.1.0`, `hooks: [{ id: eol-scan }]`.
2. Blocking commits: `args: [--fail-on=red]`, and how urgency order works.
3. Scanning the whole repository on every commit: `pass_filenames: false`, `always_run: true`, `args: [.]`.
4. Without the pre-commit framework: a plain `.git/hooks/pre-commit` script (`git diff --cached --name-only --diff-filter=ACMR -z | xargs -0 npx --yes eol-scan`), a husky snippet, and a lefthook snippet.
5. CI:
   - GitHub Actions job running `npx eol-scan . --format sarif --output eol.sarif`, then `github/codeql-action/upload-sarif`.
   - GitLab CI job running `npx eol-scan . --fail-on=red` with the JSON output as an artifact.
6. Corporate networks: system trust store by default; `SSL_CERT_FILE`; `SSL_CERT_DIR`; `HTTPS_PROXY`/`NO_PROXY`; `--debug-tls`.
7. Offline CI: `EOL_SCAN_CACHE_DIR`, warming with `eol-scan --refresh`, caching the directory, `--offline`.

`README.md` gives a short overview, install for CLI and VS Code, a link to `docs/pre-commit.md`, and a `.eolrc.toml` example copied from spec §6.

- [ ] **Step 5: Run to verify pass** — `npx vitest run packages/cli/test/hook.test.ts` → PASS.
- [ ] **Step 6: Commit** — `git commit -m "feat: pre-commit hook definition and documentation"`

---

## Phase 3 — Remaining detectors

Every detector task follows the same pattern:
- Add the detector(s) to `allDetectors`.
- Add fixture-based tests in `packages/core/test/detectors/<name>.test.ts`, using the `run(path, text, files?)` helper from Task 7 extended with a `files` map for `readFile`.
- Extend `.pre-commit-hooks.yaml` `files` until `hook.test.ts` passes.

Each task's commit includes the regex change.

### Task 12: Image references and Dockerfile

**Files:**
- Create: `packages/core/src/detectors/image-ref.ts`, `packages/core/src/detectors/dockerfile.ts`
- Test: `packages/core/test/detectors/image-ref.test.ts`, `packages/core/test/detectors/dockerfile.test.ts`

**Interfaces:**
- Produces:
```ts
export interface ImageRef { image: string; tag?: string; digest?: string; version?: string; osCodename?: string; osProduct?: string; osVersion?: string }
export function parseImageRef(ref: string): ImageRef | undefined; // undefined for 'scratch' and refs containing unresolved ${...}
export function imageFindings(ref: string, at: { file: string; range: Range }, contextPrefix: string, detector: string): Finding[]; // used by Tasks 13-14 too
```
- Detector id: `dockerfile`; globs `**/Dockerfile`, `**/Dockerfile.*`, `**/*.Dockerfile`, `**/Containerfile`, `**/Containerfile.*`.

- [ ] **Step 1: Write failing tests**

```ts
it.each([
  ['python:3.8-slim-bookworm', { image: 'python', tag: '3.8-slim-bookworm', version: '3.8', osProduct: 'debian', osVersion: 'bookworm' }],
  ['node:18-alpine3.18',       { image: 'node', version: '18', osProduct: 'alpine-linux', osVersion: '3.18' }],
  ['docker.io/library/postgres:13.4', { image: 'docker.io/library/postgres', version: '13.4' }],
  ['ubuntu:jammy',             { image: 'ubuntu', version: 'jammy' }],
  ['node:lts',                 { image: 'node', version: 'lts' }],
  ['node',                     { image: 'node', version: 'latest' }],
  ['ghcr.io/org/app:1.2@sha256:abc', { image: 'ghcr.io/org/app', version: '1.2', digest: 'sha256:abc' }],
  ['mcr.microsoft.com/dotnet/aspnet:6.0', { image: 'mcr.microsoft.com/dotnet/aspnet', version: '6.0' }],
  ['localhost:5000/x:2',       { image: 'localhost:5000/x', version: '2' }],
])('parseImageRef(%s)', (ref, exp) => expect(parseImageRef(ref)).toMatchObject(exp));
it('scratch and unresolved vars → undefined', () => { expect(parseImageRef('scratch')).toBeUndefined(); expect(parseImageRef('node:${V}')).toBeUndefined(); });
it('os codename yields second finding', () => {
  expect(imageFindings('python:3.8-slim-bookworm', at, 'Dockerfile FROM', 'dockerfile').map(f => [f.ecosystem, f.name, f.product, f.version])).toEqual([
    ['docker', 'python', undefined, '3.8'], ['runtime', 'debian', 'debian', 'bookworm']]);
  expect(imageFindings('python:3.8-slim-bookworm', at, 'Dockerfile FROM', 'dockerfile')[0].optional).toBe(true);
});
it('JDK tag segment yields eclipse-temurin finding', () => {
  expect(imageFindings('maven:3.8-eclipse-temurin-11', at, 'x', 'gitlab-ci').map(f => [f.name, f.version, f.optional ?? false])).toEqual([['maven', '3.8', true], ['eclipse-temurin', '11', false]]);
});

// dockerfile.test.ts
it('multi-stage: stage names, scratch and --platform', () => {
  const text = 'ARG NODE=18\nFROM --platform=$BUILDPLATFORM node:${NODE} AS deps\nFROM deps AS build\nFROM scratch\nFROM python:3.8-slim AS final\n';
  expect(run('Dockerfile', text).map(f => [f.name, f.version, f.range.start.line, f.context])).toEqual([
    ['node', '18', 1, 'Dockerfile FROM node:18'],
    ['python', '3.8', 4, 'Dockerfile FROM python:3.8-slim']]);
});
it('range covers the image reference only', () => expect(run('Dockerfile', 'FROM  python:3.8\n')[0].range).toEqual({ start: { line: 0, character: 6 }, end: { line: 0, character: 16 } }));
it('line continuations and lowercase from', () => expect(run('Dockerfile', 'from \\\n  node:16\n')[0]).toMatchObject({ version: '16', range: { start: { line: 1, character: 2 } } }));
it('ARG without default leaves image unrecognised', () => expect(run('Dockerfile', 'ARG V\nFROM node:${V}\n')[0]).toMatchObject({ name: 'node', version: undefined }));
it('Dockerfile.prod and api.Dockerfile are matched', () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement**

**`parseImageRef`**
- Split the digest on `@`.
- The tag is the text after the last `:` that comes after the last `/`.
- `version`:
  - the leading `\d+(\.\d+)*` of the tag;
  - else the whole tag if it is `lts|latest|stable` or a known codename;
  - else the first `-`-separated tag segment;
  - no tag → `latest`.
- `osCodename`: any tag segment in `bookworm|bullseye|buster|trixie|jammy|noble|focal` (→ debian/ubuntu), or `alpine<ver>` (→ `alpine-linux` `<ver>`).
- JDK tag segments `eclipse-temurin-<n>` / `temurin-<n>` / `corretto-<n>` yield a derived runtime finding (`eclipse-temurin` / `amazon-corretto` `<n>`).
- **`imageFindings` derived findings:**
  - It emits the image finding, then derived findings for the OS and JDK.
  - When any derived finding exists, the image finding is `optional: true`. An untracked builder image like `maven` is then dropped silently, while the JDK inside it is still checked.

**Dockerfile tokenizer**
- Joins `\` continuations, tracking the original offsets.
- Records `ARG` defaults and stage names (`AS name`, case-insensitive).
- Substitutes `${VAR}` / `$VAR` from ARG defaults.
- Skips refs equal to a prior stage name.

- [ ] **Step 4: Run to verify pass**; extend the hook regex; `hook.test.ts` passes.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): image reference parser and Dockerfile detector"`

---

### Task 13: Compose, Kubernetes/Helm YAML and devcontainer images

**Files:**
- Create: `packages/core/src/detectors/util/yaml.ts`, `packages/core/src/detectors/yaml-images.ts`, `packages/core/src/detectors/devcontainer.ts`
- Test: `packages/core/test/detectors/yaml-images.test.ts`, `packages/core/test/detectors/devcontainer.test.ts`

**Interfaces:**
- Consumes: `imageFindings` (Task 12), `rangeAt` (Task 7).
- Produces:
  - `util/yaml.ts`: `parseYamlDoc(text: string): YAML.Document.Parsed[]` (multi-document), `scalarRange(text: string, node: YAML.Scalar): Range`, `walkPairs(doc, visit: (keyPath: (string | number)[], value: YAML.Node) => void)`.
  - Detector ids:
    - `compose`: globs `**/*compose*.yml`, `**/*compose*.yaml`.
    - `yaml-images`: globs `**/values*.y?(a)ml`, `**/{k8s,kubernetes,manifests,deploy,charts,helm}/**/*.y?(a)ml`, plus `config.include` (wired in Task 8's `collectFiles`).
    - `devcontainer`: globs `**/.devcontainer/devcontainer.json`, `**/.devcontainer.json`, `**/.devcontainer/*/devcontainer.json`.

- [ ] **Step 1: Write failing tests**

```ts
it('compose services image with .env substitution', () => {
  const f = run('docker-compose.yml', 'services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n  cache:\n    image: "redis:6.2"\n  app:\n    build: .\n', { '.env': 'PG_VERSION=14\n' });
  expect(f.map(x => [x.name, x.version, x.range.start.line, x.context])).toEqual([
    ['postgres', '14', 2, 'docker-compose.yml image postgres:14'], ['redis', '6.2', 4, 'docker-compose.yml image redis:6.2']]);
});
it('compose default value used when .env lacks var', () => {});
it('k8s multi-doc manifest: containers and initContainers', () => {
  const t = 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - name: a\n      image: nginx:1.20\n---\nkind: Deployment\nspec:\n  template:\n    spec:\n      initContainers:\n        - image: busybox:1.36\n';
  expect(run('k8s/app.yaml', t).map(x => [x.name, x.version, x.range.start.line])).toEqual([['nginx', '1.20', 5], ['busybox', '1.36', 12]]);
});
it('helm values: image.repository + image.tag', () => {
  const f = run('charts/app/values.yaml', 'image:\n  repository: bitnami/postgresql\n  tag: "13.11.0"\n');
  expect(f[0]).toMatchObject({ name: 'bitnami/postgresql', version: '13.11.0', range: { start: { line: 2 } } }); // anchored on tag
});
it('include globs extend yaml-images', async () => { /* scan with config.include ['ops/*.yml'] picks up ops/svc.yml image: key */ });
it('invalid YAML throws (engine isolates it)', () => expect(() => run('docker-compose.yml', 'services: [\n')).toThrow());
it('devcontainer image (JSONC with comments)', () => {
  expect(run('.devcontainer/devcontainer.json', '{\n  // base\n  "image": "mcr.microsoft.com/devcontainers/python:3.8",\n}\n')[0]).toMatchObject({ version: '3.8', range: { start: { line: 2 } } });
});
```
Map devcontainer images `mcr.microsoft.com/devcontainers/<lang>` through `aliases.json` `docker` (add `mcr.microsoft.com/devcontainers/python → python`, `…/javascript-node → nodejs`, `…/typescript-node → nodejs`, `…/go → go`, `…/java → eclipse-temurin`, `…/dotnet → dotnet`, `…/ruby → ruby`, `…/php → php`, `…/base:<ubuntu codename>` handled by the codename finding).

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - YAML: `yaml` `parseAllDocuments` with `keepSourceTokens`. Throw on `doc.errors[0]`.
  - Compose: substitute `${VAR}`, `${VAR:-default}`, `${VAR-default}` from `.env` (via `ctx.readFile(dirname/.env)`). A failed substitution leaves the ref unresolved, so `version` is undefined.
  - Helm: when a mapping has `repository` + `tag` siblings, combine them.
  - devcontainer: `jsonc-parser` `parseTree` + `findNodeAtLocation(['image'])`.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): compose, kubernetes/helm and devcontainer image detectors"`

---

### Task 14: GitLab CI images

**Files:**
- Create: `packages/core/src/detectors/gitlab-ci.ts`
- Test: `packages/core/test/detectors/gitlab-ci.test.ts`

**Interfaces:**
- Consumes: `imageFindings` (Task 12), `parseYamlDoc`, `scalarRange` (Task 13).
- Detector id `gitlab-ci`; globs `**/.gitlab-ci.yml`, `**/.gitlab-ci.yaml`, `**/.gitlab/ci/**/*.y?(a)ml`.

- [ ] **Step 1: Write failing tests**

```ts
const yml = [
  'image: ubuntu:20.04',                       // line 0  top-level
  'default:',
  '  image: { name: "python:3.8" }',           // line 2  object form
  'variables:',
  '  PG: "13"',
  'test:',
  '  image:',
  '    name: node:16',                         // line 7
  '    entrypoint: [""]',
  '  services:',
  '    - postgres:$PG',                        // line 10 variable from top-level variables
  '    - name: redis:6',                       // line 11
  '      alias: cache',
  '.template:',
  '  image: golang:1.21',                      // line 14 hidden job still counts
  'include:',
  '  - local: ci/build.yml',
  '  - project: other/repo',                   // ignored
  '    file: x.yml',
].join('\n');
it('finds every image form', () => {
  expect(run('.gitlab-ci.yml', yml, { 'ci/build.yml': 'build:\n  image: maven:3.8-eclipse-temurin-11\n' }).map(f => [f.file, f.name, f.version, f.range.start.line])).toEqual([
    ['.gitlab-ci.yml', 'ubuntu', '20.04', 0], ['.gitlab-ci.yml', 'python', '3.8', 2], ['.gitlab-ci.yml', 'node', '16', 7],
    ['.gitlab-ci.yml', 'postgres', '13', 10], ['.gitlab-ci.yml', 'redis', '6', 11], ['.gitlab-ci.yml', 'golang', '1.21', 14],
    ['ci/build.yml', 'maven', '3.8', 1], ['ci/build.yml', 'eclipse-temurin', '11', 1]]);
});
it('context names the job', () => expect(run('.gitlab-ci.yml', 'test:\n  image: node:16\n')[0].context).toBe('.gitlab-ci.yml job "test" image node:16'));
it('string-form include and missing local include are tolerated', () => {});
it('include cycles do not loop', () => {});
it('variable defined only at job level is used for that job', () => {});
```
`maven:3.8-eclipse-temurin-11` yields both findings because of the Task 12 JDK-segment rule. The engine then drops `maven` because it is optional and untracked.

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - Walk the top-level mapping. Keys `image`, `default.image`, `<job>.image`, `<job>.services[]` and `default.services[]` take a string or `{ name }`.
  - Local includes load via `ctx.readFile`. Track visited files. Findings carry the included file's path.
  - Substitute variables from `variables:` (top level, then job level).
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): GitLab CI image and services detector"`

---

### Task 15: Manifest runtimes and framework ranges — JS, Python, Ruby, PHP

**Files:**
- Create: `packages/core/src/detectors/node-manifest.ts`, `python-manifest.ts`, `ruby-manifest.ts`, `php-manifest.ts`
- Test: `packages/core/test/detectors/manifests.test.ts`

**Interfaces:**
- Consumes: `lowerBound` (Task 3), `rangeAt` (Task 7), `jsonc-parser`, `smol-toml`.
- Detector ids and globs:
  - `package-json` `**/package.json`
  - `pyproject` `**/pyproject.toml`
  - `gemfile` `**/Gemfile`
  - `composer-json` `**/composer.json`

All emit `source: 'range'`.

- [ ] **Step 1: Write failing tests**

```ts
it('package.json engines.node and dependencies', () => {
  const t = '{\n  "engines": { "node": ">=16" },\n  "dependencies": { "@angular/core": "^15.2.0", "left-pad": "1.3.0" },\n  "devDependencies": { "electron": "~22.0.0" }\n}\n';
  expect(run('package.json', t).map(f => [f.ecosystem, f.name, f.product, f.version, f.optional ?? false, f.range.start.line])).toEqual([
    ['runtime', 'node', 'nodejs', '16.0.0', false, 1],
    ['npm', '@angular/core', undefined, '15.2.0', true, 2], ['npm', 'left-pad', undefined, '1.3.0', true, 2],
    ['npm', 'electron', undefined, '22.0.0', true, 3]]);
});
it('context strings', () => expect(run('package.json', '{"engines":{"node":">=16"}}')[0].context).toBe('package.json engines.node >=16'));
it('workspace:/file:/git deps skipped', () => {});
it('pyproject requires-python (PEP 621 and poetry)', () => {
  expect(run('pyproject.toml', '[project]\nrequires-python = ">=3.8"\ndependencies = ["Django>=4.2,<5"]\n').map(f => [f.name, f.version, f.range.start.line])).toEqual([['python', '3.8', 1], ['Django', '4.2', 2]]);
  expect(run('pyproject.toml', '[tool.poetry.dependencies]\npython = "^3.9"\ndjango = "^4.2"\n').map(f => [f.name, f.version])).toEqual([['python', '3.9'], ['django', '4.2']]);
});
it('Gemfile ruby and gems', () => expect(run('Gemfile', 'source "https://rubygems.org"\nruby "~> 3.1"\ngem "rails", "~> 7.0.4"\n').map(f => [f.name, f.version, f.range.start.line])).toEqual([['ruby', '3.1', 1], ['rails', '7.0.4', 2]]));
it('composer.json php and packages', () => expect(run('composer.json', '{"require":{"php":"^8.1","laravel/framework":"^10.0","ext-json":"*"}}').map(f => [f.name, f.version])).toEqual([['php', '8.1'], ['laravel/framework', '10.0']]));
it('unparseable range → finding with version undefined (unknown)', () => expect(run('package.json', '{"engines":{"node":"<20"}}')[0].version).toBeUndefined());
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - Ranges are computed via `lowerBound` with flavors `npm` / `pep440` / `ruby` / `composer`.
  - JSON ranges come from `jsonc-parser` node offsets.
  - For TOML ranges, find the key's line by regex within its table, since `smol-toml` gives no positions.
  - Dependency findings are `optional: true`; runtime findings are not.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): JS/Python/Ruby/PHP manifest detectors"`

---

### Task 16: Manifest runtimes — .NET, Maven, Gradle

**Files:**
- Create: `packages/core/src/detectors/dotnet-project.ts`, `maven.ts`, `gradle.ts`
- Test: `packages/core/test/detectors/jvm-dotnet.test.ts`

**Interfaces:**
- Detector ids and globs:
  - `dotnet-project` `**/*.csproj`, `**/*.fsproj`, `**/*.vbproj`, `**/Directory.Build.props`
  - `maven` `**/pom.xml`
  - `gradle` `**/build.gradle`, `**/build.gradle.kts`
- Findings are `source: 'range'` except the Spring Boot parent (exact, `source: 'lock'` — pinned version).

- [ ] **Step 1: Write failing tests**

```ts
it('TargetFramework and TargetFrameworks', () => {
  expect(run('api/api.csproj', '<Project>\n  <PropertyGroup>\n    <TargetFramework>net6.0</TargetFramework>\n  </PropertyGroup>\n</Project>').map(f => [f.product, f.version, f.range.start.line, f.range.start.character])).toEqual([['dotnet', '6.0', 2, 21]]);
  expect(run('x.csproj', '<Project><PropertyGroup><TargetFrameworks>net8.0;net6.0-windows;netstandard2.0</TargetFrameworks></PropertyGroup></Project>').map(f => f.version)).toEqual(['8.0', '6.0']);
});
it('net4x maps to dotnetfx', () => expect(run('x.csproj', '<Project><PropertyGroup><TargetFramework>net48</TargetFramework></PropertyGroup></Project>')[0]).toMatchObject({ product: 'dotnetfx', version: '4.8' }));
it('pom.xml java version properties and spring-boot parent', () => {
  const pom = '<project>\n<parent>\n<groupId>org.springframework.boot</groupId>\n<artifactId>spring-boot-starter-parent</artifactId>\n<version>2.7.18</version>\n</parent>\n<properties>\n<java.version>11</java.version>\n</properties>\n</project>';
  expect(run('pom.xml', pom).map(f => [f.ecosystem, f.name, f.version, f.range.start.line])).toEqual([
    ['maven', 'org.springframework.boot/spring-boot-starter-parent', '2.7.18', 4], ['runtime', 'java', '11', 7]]);
});
it.each(['<maven.compiler.release>17</maven.compiler.release>', '<maven.compiler.source>1.8</maven.compiler.source>'])('pom %s', (prop) => {
  expect(run('pom.xml', `<project><properties>${prop}</properties></project>`)[0].version).toBe(prop.includes('1.8') ? '8' : '17');
});
it('gradle toolchain and sourceCompatibility', () => {
  expect(run('build.gradle.kts', 'java {\n  toolchain {\n    languageVersion.set(JavaLanguageVersion.of(17))\n  }\n}\n')[0]).toMatchObject({ product: 'eclipse-temurin', version: '17', range: { start: { line: 2 } } });
  expect(run('build.gradle', "sourceCompatibility = '1.8'\n")[0].version).toBe('8');
  expect(run('build.gradle', 'java { sourceCompatibility = JavaVersion.VERSION_11 }')[0].version).toBe('11');
  expect(run('build.gradle.kts', 'plugins { id("org.springframework.boot") version "2.7.18" }')[0]).toMatchObject({ name: 'org.springframework.boot/spring-boot', version: '2.7.18' });
});
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - XML: `fast-xml-parser` is used only to validate structure. Locate values with a regex over the raw text to get offsets. (The parser's position tracking is coarse; the regex is anchored to the element name.)
  - Java runtime findings use `name: 'java'` → `eclipse-temurin` via `aliases.runtime`. `1.N` normalises to `N`.
  - .NET:
    - `netX.Y[-platform]` → `dotnet` `X.Y`
    - `net4NN` → `dotnetfx` `4.N[.N]`
    - `netstandard*` / `netcoreapp1-3.x` → `dotnet` with `netcoreappX.Y` → `X.Y`; `netstandard` is skipped
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): .NET, Maven and Gradle detectors"`

---

### Task 17: Lockfiles — npm, yarn, pnpm

**Files:**
- Create: `packages/core/src/detectors/js-lockfiles.ts`, `packages/core/src/detectors/util/manifest-anchor.ts`
- Test: `packages/core/test/detectors/js-lockfiles.test.ts`

**Interfaces:**
- Produces: `anchorInManifest(ctx: DetectContext, manifestPath: string, depName: string, kind: 'json-deps' | 'toml-deps' | 'gemfile' | 'requirements'): Range | undefined` (reused by Task 18).
- Detector ids and globs:
  - `package-lock` `**/package-lock.json`, `**/npm-shrinkwrap.json`
  - `yarn-lock` `**/yarn.lock`
  - `pnpm-lock` `**/pnpm-lock.yaml`
- Findings are `source: 'lock'`, `optional: true`, with `anchor` on the sibling `package.json` dependency line when present.

- [ ] **Step 1: Write failing tests**

```ts
const pkg = '{\n  "dependencies": {\n    "@angular/core": "^15.0.0"\n  }\n}\n';
it('package-lock v3 uses top-level node_modules entries only', () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/@angular/core': { version: '15.2.10' }, 'node_modules/x/node_modules/@angular/core': { version: '14.0.0' } } }, null, 2);
  const f = run('package-lock.json', lock, { 'package.json': pkg });
  expect(f.map(x => [x.name, x.version, x.source, x.anchor?.file, x.anchor?.range.start.line])).toEqual([['@angular/core', '15.2.10', 'lock', 'package.json', 2]]);
});
it('package-lock v1 dependencies map', () => {});
it('no package.json → no anchor; range points at lock entry', () => {});
it('yarn.lock classic and berry', () => {
  expect(run('yarn.lock', '"@angular/core@^15.0.0":\n  version "15.2.10"\n')[0]).toMatchObject({ name: '@angular/core', version: '15.2.10' });
  expect(run('yarn.lock', '"@angular/core@npm:^15.0.0":\n  version: 15.2.10\n')[0]).toMatchObject({ name: '@angular/core', version: '15.2.10' });
});
it('pnpm-lock v9 importers', () => {
  expect(run('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@angular/core':\n        specifier: ^15.0.0\n        version: 15.2.10(rxjs@7.8.1)\n")[0]).toMatchObject({ name: '@angular/core', version: '15.2.10' });
});
it('scan: lock beats package.json range for the same product', async () => { /* fixture repo js-lock → single angular item with source lock, tier red */ });
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - Only direct dependencies are emitted (top-level `node_modules/<name>` for npm; `importers['.']` and each importer for pnpm; every yarn entry whose name is in the sibling `package.json`, or all entries if there is none).
  - Versions have peer-suffix parentheses stripped.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): npm/yarn/pnpm lockfile detectors with manifest anchoring"`

---

### Task 18: Lockfiles — Python, Ruby, PHP, .NET

**Files:**
- Create: `packages/core/src/detectors/python-lockfiles.ts`, `ruby-lockfile.ts`, `php-lockfile.ts`, `nuget-lockfile.ts`
- Test: `packages/core/test/detectors/other-lockfiles.test.ts`

**Interfaces:**
- Consumes: `anchorInManifest` (Task 17).
- Detector ids and globs:
  - `uv-lock` `**/uv.lock`
  - `poetry-lock` `**/poetry.lock`
  - `pipfile-lock` `**/Pipfile.lock`
  - `requirements` `**/requirements*.txt`
  - `gemfile-lock` `**/Gemfile.lock`
  - `composer-lock` `**/composer.lock`
  - `nuget-lock` `**/packages.lock.json`

- [ ] **Step 1: Write failing tests**

```ts
it('uv.lock / poetry.lock [[package]]', () => {
  expect(run('uv.lock', 'version = 1\n\n[[package]]\nname = "django"\nversion = "4.2.16"\n')[0]).toMatchObject({ ecosystem: 'pypi', name: 'django', version: '4.2.16', source: 'lock', optional: true });
  expect(run('poetry.lock', '[[package]]\nname = "Django"\nversion = "4.2.16"\n')[0].version).toBe('4.2.16');
});
it('Pipfile.lock packages and python_version', () => {
  const f = run('Pipfile.lock', JSON.stringify({ _meta: { requires: { python_version: '3.8' } }, default: { django: { version: '==4.2.16' } } }, null, 2));
  expect(f.map(x => [x.name, x.version, x.source, x.optional ?? false])).toEqual([['python', '3.8', 'lock', false], ['django', '4.2.16', 'lock', true]]);
});
it('requirements.txt pinned only, with comments, extras and markers', () => {
  expect(run('requirements.txt', '# deps\nDjango[argon2]==4.2.16 ; python_version >= "3.8"\nrequests>=2\n-r other.txt\n').map(x => [x.name, x.version, x.range.start.line])).toEqual([['Django', '4.2.16', 1]]);
});
it('Gemfile.lock specs and RUBY VERSION', () => {
  const t = 'GEM\n  specs:\n    rails (7.0.8)\n    rack (2.2.8)\n\nRUBY VERSION\n   ruby 3.1.4p223\n';
  expect(run('Gemfile.lock', t).map(x => [x.name, x.version, x.optional ?? false])).toEqual([['rails', '7.0.8', true], ['rack', '2.2.8', true], ['ruby', '3.1.4', false]]);
});
it('composer.lock packages', () => expect(run('composer.lock', JSON.stringify({ packages: [{ name: 'laravel/framework', version: 'v10.48.2' }] }))[0]).toMatchObject({ name: 'laravel/framework', version: '10.48.2' }));
it('packages.lock.json direct deps', () => {});
it('anchors to manifest dependency line when present', () => { /* Gemfile + Gemfile.lock → rails anchored to Gemfile line of gem "rails" */ });
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement.** Gemfile.lock emits only top-level `specs` gems (four-space indent). Runtime findings from lockfiles (`RUBY VERSION`, `python_version`) are not optional.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): Python/Ruby/PHP/.NET lockfile detectors"`

---

### Task 19: GitHub Actions

**Files:**
- Create: `packages/core/src/detectors/github-actions.ts`
- Test: `packages/core/test/detectors/github-actions.test.ts`

**Interfaces:**
- Consumes: `parseYamlDoc`, `scalarRange`, `walkPairs` (Task 13).
- Detector id `github-actions`; globs `**/.github/workflows/*.y?(a)ml`.
- Findings are `source: 'ci'`.

- [ ] **Step 1: Write failing tests**

```ts
const wf = [
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-20.04',                                   // 2
  '    strategy:',
  '      matrix:',
  '        node: [16, 20]',                                      // 5
  '        os: [ubuntu-22.04, windows-2019]',                    // 6
  '    steps:',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: ${{ matrix.node }}',                  // 10
  '      - uses: actions/setup-python@v5',
  '        with:',
  "          python-version: '3.8'",                             // 13
  '  build:',
  '    runs-on: ${{ matrix.os }}',
  '  other:',
  '    runs-on: [self-hosted, linux]',
  '  latest:',
  '    runs-on: ubuntu-latest',
].join('\n');
it('runners, matrix expansion and setup-* versions', () => {
  expect(run('.github/workflows/ci.yml', wf).map(f => [f.product, f.version, f.range.start.line])).toEqual([
    ['github-actions-runner-images', 'ubuntu-20.04', 2],
    ['nodejs', '16', 5], ['nodejs', '20', 5],                    // matrix values anchored at the matrix line
    ['python', '3.8', 13],
    ['github-actions-runner-images', 'ubuntu-22.04', 6], ['github-actions-runner-images', 'windows-2019', 6]]);
});
it('ubuntu-latest and self-hosted produce no findings', () => {});
it('setup-java distribution maps vendor', () => {
  expect(run('.github/workflows/j.yml', 'jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          distribution: corretto\n          java-version: 11\n').find(f => f.product !== 'github-actions-runner-images')).toMatchObject({ product: 'amazon-corretto', version: '11' });
});
it.each([['setup-go', 'go-version', '1.21', 'go'], ['setup-dotnet', 'dotnet-version', '6.0.x', 'dotnet']])('%s', (action, key, v, product) => {});
it('node-version-file is skipped (the version file detector covers it)', () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - Expand `${{ matrix.<key> }}` from `strategy.matrix.<key>` arrays and `include` entries.
  - Matrix-sourced findings anchor at the matrix value's scalar.
  - Strip `.x` suffixes.
  - Map `setup-java` distributions via `aliases.javaVendors`; `temurin` is the default.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): GitHub Actions runner and setup-* detector"`

---

### Task 20: Infrastructure as code — Terraform, Serverless, SAM/CloudFormation

**Files:**
- Create: `packages/core/src/detectors/terraform.ts`, `packages/core/src/detectors/serverless-sam.ts`
- Test: `packages/core/test/detectors/iac.test.ts`

**Interfaces:**
- Detector ids and globs:
  - `terraform` `**/*.tf`
  - `serverless` `**/serverless.y?(a)ml`
  - `sam` `**/template.y?(a)ml`, `**/*.template.y?(a)ml`
- Findings are `source: 'iac'`; `terraform required_version` is `source: 'range'`.

- [ ] **Step 1: Write failing tests**

```ts
it('terraform required_version, lambda runtime, rds engine_version, eks version', () => {
  const tf = [
    'terraform {',
    '  required_version = ">= 1.5.0"',                         // 1
    '}',
    'resource "aws_lambda_function" "f" {',
    '  runtime = "nodejs16.x"',                                // 4
    '}',
    'resource "aws_db_instance" "db" {',
    '  engine         = "postgres"',
    '  engine_version = "13.7"',                               // 8
    '}',
    'resource "aws_rds_cluster" "c" {',
    '  engine         = "aurora-mysql"',                       // aurora → skipped in v1
    '  engine_version = "8.0.mysql_aurora.3.04.0"',
    '}',
    'resource "aws_eks_cluster" "k" {',
    '  version = "1.28"',                                      // 15
    '}',
  ].join('\n');
  expect(run('main.tf', tf).map(f => [f.product, f.version, f.range.start.line])).toEqual([
    ['terraform', '1.5.0', 1], ['aws-lambda', 'nodejs16.x', 4], ['amazon-rds-postgresql', '13.7', 8], ['amazon-eks', '1.28', 15]]);
});
it('engine mysql → amazon-rds-mysql', () => {});
it('variables/interpolations are skipped', () => expect(run('main.tf', 'resource "aws_lambda_function" "f" {\n  runtime = var.rt\n}\n')).toEqual([]));
it('serverless provider.runtime and per-function runtime', () => {
  expect(run('serverless.yml', 'provider:\n  name: aws\n  runtime: python3.8\nfunctions:\n  a:\n    runtime: nodejs16.x\n').map(f => [f.product, f.version])).toEqual([['aws-lambda', 'python3.8'], ['aws-lambda', 'nodejs16.x']]);
});
it('SAM Globals and Resources Runtime with CFN tags', () => {
  expect(run('template.yaml', 'AWSTemplateFormatVersion: "2010-09-09"\nGlobals:\n  Function:\n    Runtime: python3.9\nResources:\n  F:\n    Type: AWS::Serverless::Function\n    Properties:\n      Runtime: !Ref Rt\n      CodeUri: !Sub "${AWS::StackName}"\n').map(f => f.version)).toEqual(['python3.9']);
});
it('template.yaml without AWSTemplateFormatVersion or Transform is ignored', () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement**
  - Terraform: a line-oriented block scanner (track `resource "<type>" "<name>" {` and brace depth); string attribute values only. `required_version` uses `lowerBound(v, 'ruby')`, since Terraform's `~>` has Ruby semantics. Lambda runtime values match `aws-lambda` release names exactly (spec §4).
  - YAML: parse with a custom schema that accepts the CFN tags `!Ref`, `!Sub`, `!GetAtt`, `!If`, `!Join` as opaque values.
- [ ] **Step 4: Run to verify pass**; extend the hook regex.
- [ ] **Step 5: Commit** — `git commit -m "feat(core): Terraform, Serverless and SAM detectors"`

---

## Phase 4 — Language server

### Task 21: `eol-lsp` — diagnostics, watching, inventory

**Files:**
- Create: `packages/cli/src/lsp/main.ts`, `packages/cli/src/lsp/server.ts`, `packages/cli/src/lsp/diagnostics.ts`, `packages/cli/src/lsp/workspace.ts`
- Modify: `packages/cli/build.mjs` (add `src/lsp/main.ts` → `dist/eol-lsp.js`)
- Test: `packages/cli/test/lsp/server.test.ts`, `packages/cli/test/lsp/diagnostics.test.ts`

**Interfaces:**
- Consumes: core `scan`, `loadConfig`, `loadCatalog`, `buildCatalog`, `buildCaBundle`, `createFetch`, `todayIso`, protocol constants and types (Task 8).
- Produces:
```ts
// diagnostics.ts
export function toDiagnostics(items: InventoryItem[], folderUri: string, severities: Record<'red' | 'yellow' | 'orange', Severity>, unrecognised: 'off' | 'hint'): Map<string /* file uri */, Diagnostic[]>;
export function configDiagnostics(err: ConfigError | undefined, warnings: ConfigWarning[]): Diagnostic[];
// server.ts
export interface ServerDeps { loadCatalog: typeof loadCatalog; now: () => Date; env: Record<string, string | undefined>; debounceMs?: number; catalogCheckMs?: number }
export function startServer(connection: Connection, deps: ServerDeps): void;
```

- [ ] **Step 1: Write failing tests**

```ts
// diagnostics.test.ts
it('maps tiers to severity, code, href, data', () => {
  const d = toDiagnostics([redItem, yellowItem, orangeItem, ignoredItem, unknownItem], 'file:///r', DEFAULT_SEVERITIES, 'off').get('file:///r/.nvmrc')!;
  expect(d[0]).toEqual({ range: redItem.anchorRange, severity: DiagnosticSeverity.Error, code: 'EOL001', codeDescription: { href: 'https://endoflife.date/nodejs' }, source: 'eol-scan', message: redItem.message,
    data: { itemId: redItem.id, folderUri: 'file:///r', product: 'nodejs', cycle: '16', tier: 'red', link: 'https://endoflife.date/nodejs', file: '.nvmrc' } });
  // yellow → Warning EOL003; orange → Information EOL002; ignored omitted; unknown omitted when 'off'
});
it('unknown items become Hint EOL000 when unrecognised = hint', () => {});
it('severity overrides apply', () => {});
it('config warnings and errors become diagnostics on .eolrc.toml lines', () => {});

// server.test.ts — in-process: PassThrough streams, createConnection(server side), createMessageConnection(client side)
it('publishes diagnostics for the workspace after initialized', async () => {
  const c = await startTestClient({ rootUri: uri(repo('basic')), initializationOptions: { offline: true } });
  const diag = await c.nextDiagnostics(uri(repo('basic'), '.nvmrc'));
  expect(diag[0].code).toBe('EOL001');
});
it('eol/inventory returns folders and catalog info', async () => {
  const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
  expect(inv.folders[0].items.map(i => i.file)).toContain('.nvmrc');
  expect(inv.catalog.stale).toBe(false);
});
it('rescans on watched file change, debounced', async () => {
  // write .nvmrc "24", send workspace/didChangeWatchedFiles twice within 50ms; expect exactly one eol/inventoryChanged and empty diagnostics for .nvmrc
});
it('clears diagnostics for files that no longer have findings', async () => {});
it('multi-root: each folder uses its own .eolrc.toml', async () => {});
it('invalid .eolrc.toml → diagnostic on config file and defaults used', async () => {});
it('catalog unavailable → window/showMessage error and inventory.catalog.error set', async () => {});
it('display severity override via workspace/didChangeConfiguration re-publishes', async () => {});
it('re-checks catalog when TTL expires (catalogCheckMs)', async () => {});
```
`startTestClient` uses `deps.now = () => new Date(2026, 9, 19)`, a `loadCatalog` stub returning the fixture, and `debounceMs: 20`.

- [ ] **Step 2: Run to verify fail** — `npx vitest run packages/cli/test/lsp` → FAIL.

- [ ] **Step 3: Implement `startServer`**

**Capabilities**
- `textDocumentSync: None` (scans read disk).
- `codeActionProvider` (wired in Task 22).
- `executeCommandProvider.commands`: all `SERVER_COMMANDS` values.
- `workspace.workspaceFolders.supported`.

**On `initialized`**
- Register `workspace/didChangeWatchedFiles` dynamically with the union of detector globs plus `**/.eolrc.toml`.
- Load the catalog via `deps.loadCatalog` (`dir` from `defaultCacheDir`; `fetch` from `createFetch(buildCaBundle().ca, env)`).
- Scan each folder, then publish.

**Scanning and publishing**
- Debounce rescans per folder with `debounceMs` (default 300).
- `setInterval(catalogCheckMs ?? 3_600_000)` reloads the catalog (TTL logic lives in `loadCatalog`). If `fetchedAt` changed, rescan.
- Track the published URIs per folder and send empty arrays for URIs that dropped out.
- Display settings come from `initializationOptions` and `workspace/didChangeConfiguration` (`settings.eol`: `DisplaySettings`).

**Entry point:** `main.ts` → `startServer(createConnection(ProposedFeatures.all), { loadCatalog, now: () => new Date(), env: process.env })` (stdio via the `--stdio` argv).

- [ ] **Step 4: Run to verify pass** — Expected: PASS. Also `node packages/cli/build.mjs` emits `dist/eol-lsp.js`.

- [ ] **Step 5: Commit** — `git commit -m "feat(lsp): eol-lsp diagnostics, file watching and inventory protocol"`

---

### Task 22: `eol-lsp` — code actions and commands

**Files:**
- Create: `packages/cli/src/lsp/code-actions.ts`, `packages/cli/src/lsp/commands.ts`
- Modify: `packages/cli/src/lsp/server.ts`
- Test: `packages/cli/test/lsp/code-actions.test.ts`

**Interfaces:**
- Consumes: `appendIgnore`, `findConfigFile` (Task 4); `DiagnosticData`, `AddIgnoreArgs`, `SERVER_COMMANDS` (Task 8).
- Produces:
```ts
export function codeActionsFor(diagnostics: Diagnostic[], docUri: string, fileText: string): CodeAction[];
export function commentPrefixFor(path: string): { open: string; close: string } | undefined; // undefined → file type has no comments
export function executeAddIgnore(args: AddIgnoreArgs, fs: { read(p: string): string | undefined; write(p: string, s: string): void }): string; // returns config path written
```

- [ ] **Step 1: Write failing tests**

```ts
it('offers three actions for an eol diagnostic in a Dockerfile', () => {
  const a = codeActionsFor([redDiag], 'file:///r/Dockerfile', 'FROM python:3.8\n');
  expect(a.map(x => x.title)).toEqual(['Ignore python 3.8 in .eolrc.toml', 'Add eol-ignore comment', 'Open python on endoflife.date']);
  expect(a[0].command).toEqual({ title: 'Ignore python 3.8 in .eolrc.toml', command: 'eol.server.addIgnore', arguments: [{ folderUri: 'file:///r', product: 'python', cycle: '3.8' }] });
  expect(a[1].edit!.changes!['file:///r/Dockerfile']).toEqual([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '# eol-ignore\n' }]);
});
it('preserves indentation of the target line for the comment', () => {});
it('no comment action for package.json / lockfiles (.json)', () => expect(codeActionsFor([redDiag], 'file:///r/package.json', '{}').map(x => x.title)).not.toContain('Add eol-ignore comment'));
it.each([['Dockerfile', '#'], ['a.yml', '#'], ['main.tf', '#'], ['.nvmrc', undefined], ['x.csproj', '<!--'], ['devcontainer.json', '//'], ['build.gradle.kts', '//'], ['.tool-versions', '#']])('commentPrefixFor(%s)', (p, open) => expect(commentPrefixFor(p)?.open).toBe(open));
it('executeAddIgnore appends to existing config or creates one at folder root', () => {});
it('eol.server.openUrl calls window/showDocument with external: true', async () => {});
it('eol.server.refresh forces catalog refresh then rescans', async () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.
- [ ] **Step 3: Implement** and wire `onCodeAction` / `onExecuteCommand` in `server.ts`. After `addIgnore`, rescan the folder.
- [ ] **Step 4: Run to verify pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(lsp): ignore/comment/open code actions and server commands"`

---

## Phase 5 — VS Code extension

### Task 23: Extension client, settings and status bar

**Files:**
- Create: `packages/vscode/package.json`, `packages/vscode/tsconfig.json`, `packages/vscode/build.mjs`, `packages/vscode/src/extension.ts`, `packages/vscode/src/client.ts`, `packages/vscode/src/statusbar.ts`, `packages/vscode/src/inventory-store.ts`, `packages/vscode/media/eol.svg`
- Test: `packages/vscode/test/unit/statusbar.test.ts`, `packages/vscode/test/unit/inventory-store.test.ts`

**Interfaces:**
- Consumes: protocol (Task 8); `dist/eol-lsp.js` (Task 21), bundled to `packages/vscode/dist/server.js`.
- Produces:
```ts
// inventory-store.ts — single source for tree, decorations, status bar
export class InventoryStore { readonly onDidChange: vscode.Event<InventoryPayload>; current: InventoryPayload | undefined; set(p: InventoryPayload): void; itemsForFile(uri: string): InventoryItem[]; counts(): { red: number; yellow: number; orange: number } }
// statusbar.ts
export function statusText(counts: { red: number; yellow: number; orange: number }, catalog: InventoryPayload['catalog'], now: Date): { text: string; tooltip: string };
```
- `package.json` contributes (exact ids):
  - **views:** viewsContainer `activitybar` id `eol` title `End of Life` icon `media/eol.svg`; view `eol.tree` name `End of Life`.
  - **commands:** `eol.rescan` "Rescan", `eol.refreshCache` "Refresh endoflife.date data", `eol.groupBy` "Group by…", `eol.openConfig` "Open .eolrc.toml", `eol.ignoreUntil` "Ignore until…", `eol.ignoreInFile` "Ignore in this file", `eol.copyUpgrade` "Copy upgrade suggestion", `eol.openOnSite` "Open on endoflife.date".
  - **colors:** `eol.redColor` / `eol.orangeColor` / `eol.yellowColor` with defaults from Global Constraints, the same for dark, light and highContrast.
  - **configuration:**

| Setting | Type | Default |
|---|---|---|
| `eol.severity.red` | enum | `error` |
| `eol.severity.yellow` | enum | `warning` |
| `eol.severity.orange` | enum | `information` |
| `eol.decorations.gutter` | boolean | `true` |
| `eol.decorations.overviewRuler` | boolean | `true` |
| `eol.decorations.inlineText` | boolean | `true` |
| `eol.tree.groupBy` | enum `status|file|product` | `status` |
| `eol.serverPath` | string | `""` |
| `eol.offline` | boolean | `false` |
| `eol.trace.server` | enum `off|messages|verbose` | `off` |

  - **activationEvents:** `workspaceContains:` entries for `**/.nvmrc`, `**/Dockerfile`, `**/.gitlab-ci.yml`, `**/package.json`, `**/pyproject.toml`, `**/go.mod`, `**/*.csproj`, `**/pom.xml`, `**/.github/workflows/*.yml`, `**/*.tf`, `**/.eolrc.toml`; plus `onView:eol.tree`.

- [ ] **Step 1: Write failing unit tests** (plain vitest, with `vscode` aliased to a tiny stub in `test/unit/vscode-stub.ts`)

```ts
it.each([
  [{ red: 2, yellow: 2, orange: 1 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL 2🔴 2🟡 1🟠'],
  [{ red: 0, yellow: 0, orange: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL ✓'],
  [{ red: 1, yellow: 0, orange: 0 }, { stale: true, fetchedAt: '2026-10-14T08:00:00Z' }, '$(warning) EOL data 5d old'],
  [{ red: 0, yellow: 0, orange: 0 }, { stale: false, error: 'offline' }, '$(error) EOL data unavailable'],
])('statusText %o', (counts, catalog, text) => expect(statusText(counts, catalog as any, new Date('2026-10-19T12:00:00Z')).text).toBe(text));
it('counts exclude ignored and unknown', () => {});
it('itemsForFile matches anchorFile under folder uri', () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement**

**`client.ts`**
- `LanguageClient('eol-scan', 'eol-scan', serverOptions, clientOptions)`.
- `serverOptions`: `{ module: <eol.serverPath || context.asAbsolutePath('dist/server.js')>, transport: TransportKind.stdio }`.
- `clientOptions`:
  - `documentSelector: [{ scheme: 'file' }]`
  - `initializationOptions` from the settings
  - `synchronize.configurationSection: 'eol'`
  - middleware: in `provideCodeActions`, drop the server's `Ignore … in .eolrc.toml` action; Task 26 replaces it with "Ignore until…".
- On ready, request `eol/inventory` and subscribe to `eol/inventoryChanged` → `store.set`.

**Status bar:** clicking runs `workbench.view.extension.eol`.

**`build.mjs`**
- Bundles `src/extension.ts` → `dist/extension.cjs` (cjs, external `vscode`).
- Bundles `../cli/src/lsp/main.ts` → `dist/server.js`.

- [ ] **Step 4: Run to verify pass** → PASS; `node packages/vscode/build.mjs` succeeds.
- [ ] **Step 5: Commit** — `git commit -m "feat(vscode): language client, inventory store and status bar"`

---

### Task 24: Tree view

**Files:**
- Create: `packages/vscode/src/tree.ts`
- Modify: `packages/vscode/src/extension.ts`
- Test: `packages/vscode/test/unit/tree.test.ts`

**Interfaces:**
- Consumes: `InventoryStore` (Task 23).
- Produces:
```ts
export type GroupBy = 'status' | 'file' | 'product';
export type Node = { kind: 'folder'; uri: string; name: string } | { kind: 'group'; key: string; label: string; tier?: Tier; count: number } | { kind: 'item'; item: InventoryItem; folderUri: string };
export function buildTree(payload: InventoryPayload, groupBy: GroupBy): TreeModel; // pure; TreeModel = { roots: Node[]; children(n: Node): Node[] }
export function itemLabel(item: InventoryItem, groupBy: GroupBy, now: string): { label: string; description: string; tooltip: string };
export class EolTreeProvider implements vscode.TreeDataProvider<Node> {}
```

- [ ] **Step 1: Write failing tests** (pure functions)

```ts
it('status grouping order and counts; Supported and Unrecognised collapsed', () => {
  const m = buildTree(single(items), 'status');
  expect(m.roots.map(n => n.kind === 'group' && [n.label, n.count])).toEqual([
    ['End of life', 2], ['Expiring soon', 2], ['Active support ended', 1], ['Supported', 9], ['Unrecognised', 3]]);
});
it('ignored items appear under an "Ignored" group at the end', () => {});
it('empty groups are omitted', () => {});
it('multi-root adds a folder level', () => {});
it('file grouping: file nodes sorted, items by line', () => {});
it('product grouping', () => {});
it('itemLabel', () => {
  expect(itemLabel(redPython38, 'status', '2026-10-19')).toEqual({
    label: 'python 3.8', description: 'Dockerfile:1 · EOL 2024-10-07 (2 years ago)',
    tooltip: expect.stringContaining('Latest patch: 3.8.20') });
});
```
`itemLabel` `description` formats:
- red: `EOL <date> (<relative>)`
- yellow: `EOL <date> (in N days)`
- orange: `Active support ended <date> · EOL <eol>`
- ok: `Supported until <eolFrom>`
- unknown: `Unrecognised`

Relative-age wording: `today`; `N days ago` (<60 days); `N months ago` with `Math.round(days / 30.44)` (<730 days); otherwise `N years ago` with `Math.round(days / 365)`.

`tooltip` (markdown) lines:
- `Released <releaseDate>`
- `Latest patch: <latestPatch>`
- `Upgrade: <latest.cycle> (supported until <latest.eolFrom>)`
- `[endoflife.date](<link>)`

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement `EolTreeProvider`**

- **Item rendering:**
  - Icons: `ThemeIcon('circle-filled', new ThemeColor('eol.redColor'))` and the yellow/orange equivalents; `pass` for ok; `question` for unknown.
  - Item command: `vscode.open` on the anchor with `selection: anchorRange`.
  - `contextValue`: `eolItem.<tier>`.
- **Group by:** persisted in `context.workspaceState` (`eol.groupBy`), initialised from `eol.tree.groupBy`.
- **Badge:** `{ value: red + yellow, tooltip: '<n> end of life, <n> expiring soon' }`.
- **Footer:** `treeView.message` shows `Last refreshed <fetchedAt local> · cache expires in <h>h`.
- **Commands wired here:**
  - `eol.rescan` / `eol.refreshCache` → `client.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.rescan | refresh })`
  - `eol.groupBy` → quick pick
  - `eol.openConfig` → open or create the folder's `.eolrc.toml`
  - `eol.copyUpgrade` → clipboard `Upgrade <product> <cycle> → <latest.cycle> (supported until <eolFrom>)`
  - `eol.openOnSite` → `env.openExternal(link)`
- **Menus:** `view/title` for rescan/refresh/groupBy/openConfig; `view/item/context` for the item commands (`when: viewItem =~ /^eolItem/`).

- [ ] **Step 4: Run to verify pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(vscode): End of Life tree view"`

---

### Task 25: Editor decorations

**Files:**
- Create: `packages/vscode/src/decorations.ts`, `packages/vscode/media/dot-red.svg`, `dot-orange.svg`, `dot-yellow.svg`
- Modify: `packages/vscode/src/extension.ts`
- Test: `packages/vscode/test/unit/decorations.test.ts`

**Interfaces:**
- Consumes: `InventoryStore` (Task 23).
- Produces: `decorationSpecs(items: InventoryItem[], today: string, opts: { inlineText: boolean }): Record<'red' | 'yellow' | 'orange', { range: Range; after?: string }[]>` (pure) and `class EolDecorations` (applies to visible editors on store change, editor change and settings change).

- [ ] **Step 1: Write failing tests**

```ts
it('one entry per non-ignored tiered item, anchored on the anchor line', () => {
  const s = decorationSpecs([redPython38, yellowPg14, orangeNode22, ignoredItem, okItem, unknownItem], '2026-10-19', { inlineText: true });
  expect(s.red).toEqual([{ range: redPython38.anchorRange, after: '● EOL 2 years ago' }]);
  expect(s.yellow[0].after).toBe('● EOL in 24 days');
  expect(s.orange[0].after).toBe('● Active support ended 12 months ago'); // 363 days
});
it('inlineText off → no after text', () => {});
```

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement `EolDecorations`**

- One `TextEditorDecorationType` per tier, built from:
  - `gutterIconPath` (the SVG dots, used when `eol.decorations.gutter` is set);
  - `overviewRulerColor: new ThemeColor('eol.<tier>Color')` and `overviewRulerLane: Right` (when `overviewRuler` is set);
  - `after: { color: new ThemeColor('eol.<tier>Color'), margin: '0 0 0 2em', fontStyle: 'italic' }`;
  - `isWholeLine: false`, no border or underline.
- Recreate the types on `onDidChangeConfiguration('eol.decorations')`.

- [ ] **Step 4: Run to verify pass** → PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(vscode): gutter, ruler and inline decorations"`

---

### Task 26: Quick fixes, packaging and smoke test

**Files:**
- Create: `packages/vscode/src/quickfix.ts`, `packages/vscode/test/smoke/index.ts`, `packages/vscode/test/smoke/run.ts`, `packages/vscode/test/smoke/fixture/` (`.nvmrc` = `16`, `Dockerfile` = `FROM python:3.8-slim`)
- Modify: `packages/vscode/src/extension.ts`, `packages/vscode/package.json` (scripts `package`, `publish:vsce`, `publish:ovsx`, `test:smoke`)
- Test: `packages/vscode/test/unit/quickfix.test.ts`, smoke test

**Interfaces:**
- Consumes: `SERVER_COMMANDS.addIgnore`, `AddIgnoreArgs`, `DiagnosticData` (Task 8).
- Produces: `validateUntil(input: string, today: string): string | undefined` (error message or undefined) and `class IgnoreUntilProvider implements vscode.CodeActionProvider`.

- [ ] **Step 1: Write failing unit tests**

```ts
it.each([['2027-01-31', undefined], ['2026-10-19', 'Date must be in the future.'], ['2027-02-30', 'Use YYYY-MM-DD.'], ['next week', 'Use YYYY-MM-DD.']])('validateUntil(%s)', (v, err) =>
  expect(validateUntil(v, '2026-10-19')).toBe(err));
```

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement**

**`IgnoreUntilProvider`**
- Provides `Ignore <product> <cycle> until…` for diagnostics with `source === 'eol-scan'`.
- Its command `eol.ignoreUntil(data: DiagnosticData)`:
  1. `showInputBox` for the date (default today + 90 days, validated with `validateUntil`).
  2. `showInputBox` for the reason (required, non-empty).
  3. Execute `SERVER_COMMANDS.addIgnore` with `{ folderUri, product, cycle, until, reason }`.
- `eol.ignoreInFile` (tree context) sends `{ folderUri, product, cycle, file: anchorFile }` with the same prompts.

**Packaging scripts**
- `vsce package --no-dependencies` (everything is bundled); `.vscodeignore` excludes `src`, `test`, `node_modules`.
- Publish scripts: `vsce publish` and `ovsx publish`.

- [ ] **Step 4: Write the smoke test** (`@vscode/test-electron`, run via `npm run test:smoke -w packages/vscode`)

```ts
// test/smoke/index.ts — runs inside the extension host with EOL_SCAN_CACHE_DIR pointing at a pre-seeded cache (fixture catalog + fresh meta.json) and eol.offline = true
it('activates, publishes diagnostics and fills the tree', async () => {
  const ext = vscode.extensions.getExtension('eol-scan.eol-scan')!;
  await ext.activate();
  const uri = vscode.Uri.file(join(fixture, '.nvmrc'));
  await waitFor(() => vscode.languages.getDiagnostics(uri).some(d => d.code === 'EOL001' || (d.code as any)?.value === 'EOL001'));
  const counts = ext.exports.store.counts();
  expect(counts.red).toBeGreaterThanOrEqual(2);
});
it('extension host Node supports the system trust store API', () => {
  expect(typeof (require('node:tls') as any).getCACertificates).toBe('function');
});
```
`extension.ts` `activate` returns `{ store }` for this test. If the trust-store assertion fails, raise `engines.vscode` to the first release whose `process.versions.node` ≥ 22.15, and record the chosen version in Global Constraints.

- [ ] **Step 5: Run unit and smoke tests**

Run: `npx vitest run packages/vscode && npm run test:smoke -w packages/vscode`
Expected: PASS (on headless Linux, run under `xvfb-run -a`).

- [ ] **Step 6: Package**

Run: `npm run package -w packages/vscode`
Expected: `packages/vscode/eol-scan-0.1.0.vsix` created; `unzip -l` shows `extension/dist/extension.cjs` and `extension/dist/server.js`.

- [ ] **Step 7: Commit** — `git commit -m "feat(vscode): ignore-until quick fix, packaging and smoke test"`

---

### Task 27: CI and nightly alias check

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/nightly.yml`, `scripts/check-aliases.mjs`
- Test: `packages/core/test/check-aliases.test.ts`

**Interfaces:**
- Produces: `checkAliases(raw: RawCatalogFile, aliases: object, detectorProducts: string[]): string[]` (exported from `scripts/check-aliases.mjs`; returns problems such as `aliases.npm["next"] → "nextjs" not in catalog`).

- [ ] **Step 1: Write failing test**

```ts
it('reports alias targets missing from the catalog', () => {
  expect(checkAliases(fixtureRaw, { npm: { next: 'nextjs', foo: 'no-such-product' } }, ['nodejs'])).toEqual(['aliases.npm["foo"] → "no-such-product" not in catalog']);
});
it('reports hard-coded detector products missing from the catalog', () => {});
it('passes for the committed aliases.json against the fixture', () => expect(checkAliases(fixtureRaw, aliases, DETECTOR_PRODUCTS)).toEqual([]));
```
`DETECTOR_PRODUCTS` is a new export in `packages/core/src/detectors/index.ts`: every product id hard-coded in detectors (`nodejs`, `python`, `ruby`, `go`, `rust`, `dotnet`, `dotnetfx`, `eclipse-temurin`, `amazon-corretto`, `azul-zulu`, `debian`, `ubuntu`, `alpine-linux`, `terraform`, `aws-lambda`, `amazon-rds-postgresql`, `amazon-rds-mysql`, `amazon-eks`, `github-actions-runner-images`, `php`).

- [ ] **Step 2: Run to verify fail** → FAIL.

- [ ] **Step 3: Implement**
  - **`check-aliases.mjs`:** run directly, it fetches the live catalog, prints problems and exits 1 if any.
  - **`ci.yml`:** on push and pull request; Node 22.x and 24.x on ubuntu-latest; steps `npm ci`, `npm run typecheck`, `npm test`, build CLI, `xvfb-run -a npm run test:smoke -w packages/vscode`, `npm run package -w packages/vscode`; upload the `.vsix` artifact.
  - **`nightly.yml`:** `schedule: cron '0 4 * * *'` + `workflow_dispatch`; runs `node scripts/check-aliases.mjs`.

- [ ] **Step 4: Run to verify pass** → PASS. Also run `node scripts/check-aliases.mjs` locally → prints `aliases OK` and exits 0.

- [ ] **Step 5: Final verification**

Run: `npm run typecheck && npm test && node packages/cli/build.mjs && node packages/cli/dist/eol-scan.js . --today 2026-10-19`
Expected: all green. The CLI prints a summary for this repo (likely `0 end of life …` or findings from fixtures, which are excluded only if under `test/fixtures`; add `**/test/fixtures/**` to this repo's own `.eolrc.toml` `exclude`).

- [ ] **Step 6: Commit** — `git commit -m "ci: test matrix, packaging and nightly alias check"`
