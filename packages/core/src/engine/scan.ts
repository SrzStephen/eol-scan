import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Catalog } from '../catalog.js';
import { classify } from '../classify.js';
import { matchIgnore } from '../config/ignore.js';
import type { Config } from '../config/defaults.js';
import { allDetectors } from '../detectors/index.js';
import { invalidJsonMessage, isTerraformJson, tfstateDetectors } from '../detectors/tfstate.js';
import type { Detector, Finding, SourceFile } from '../detectors/types.js';
import { formatMessage, latestSupported, unknownMessage } from '../messages.js';
import { matchCycle } from '../matcher.js';
import type { Ecosystem, ExtendedSupport, Range, Source, Tier } from '../types.js';
import { collectFiles } from './collect.js';
import { hasInlineIgnoreLines, splitLines } from './inline-ignore.js';
import { resolvePrecedence } from './resolve.js';

export { collectFiles } from './collect.js';
export { hasInlineIgnore } from './inline-ignore.js';
export { resolvePrecedence } from './resolve.js';

export interface InventoryItem {
  id: string;
  detector: string; ecosystem: Ecosystem; name: string; rawVersion: string; version?: string; source: Source; context: string;
  file: string; range: Range; anchorFile: string; anchorRange: Range;
  product?: string; productLabel?: string; cycle?: string; releaseDate?: string; latestPatch?: string;
  tier: Tier; kind?: 'eol' | 'eoas' | 'eoes'; date?: string; until?: string; daysUntil?: number;
  extendedSupport?: ExtendedSupport;
  message: string; link?: string;
  latest?: { cycle: string; eolFrom: string | null };
  ignoredBy?: { kind: 'config'; index: number; line: number; hasReason: boolean } | { kind: 'inline' };
}
export interface ScanError { file: string; message: string }
export interface ScanResult {
  items: InventoryItem[]; errors: ScanError[];
  /** Root-relative files detectors read beyond the collected ones (e.g. GitLab includes), so callers can watch them. */
  watch?: string[];
}
export interface ScanOptions { root: string; files?: string[]; config: Config; catalog: Catalog; today: string; detectors?: Detector[];
  /** Extra Terraform state / `terraform show -json` documents scanned in addition to the files (path is a display name). */
  extraInputs?: SourceFile[] }

const within = (root: string, abs: string): boolean => {
  const r = relative(root, abs);
  return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

/** realpath, or undefined when the path does not exist (nothing to read there anyway). */
function real(p: string): string | undefined {
  try { return realpathSync(p); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

/** True when `rel` resolves inside `root`, lexically and after resolving symlinks (so a link cannot escape the root). */
function inside(root: string, rel: string): boolean {
  const abs = resolve(root, rel);
  if (!within(resolve(root), abs)) return false;
  const target = real(abs);
  if (target === undefined) return true; // missing: the read fails on its own
  const realRoot = real(resolve(root)) ?? resolve(root);
  return within(realRoot, target);
}

/** `contain`: apply the symlink-aware containment check (reads detectors ask for); collected files skip it. */
function readText(root: string, rel: string, contain = true): string | undefined {
  if (contain ? !inside(root, rel) : !within(resolve(root), resolve(root, rel))) return undefined;
  try { return readFileSync(join(root, rel), 'utf8'); } catch { return undefined; }
}

export async function scan(opts: ScanOptions): Promise<ScanResult> {
  const { root, config, catalog, today } = opts;
  const detectors = opts.detectors ?? allDetectors;
  const errors: ScanError[] = [];
  const collected = await collectFiles(root, detectors, config, opts.files, errors);

  // Text read through ctx.readFile (small: includes, sibling manifests). Collected files' text is released once
  // their detectors have run, so a large workspace is never held in memory at once.
  const textCache = new Map<string, string | undefined>();
  const extraText = new Map<string, string>();
  const processed = new Set<string>();
  for (const x of opts.extraInputs ?? []) {
    // Explicit inputs: report unparseable or non-Terraform JSON instead of silently yielding nothing.
    let parsed = true;
    try { JSON.parse(x.text); } catch { parsed = false; }
    if (!parsed) { errors.push({ file: x.path, message: invalidJsonMessage(x.text) }); continue; }
    if (!isTerraformJson(x.text)) { errors.push({ file: x.path, message: 'JSON is not a Terraform state or `terraform show -json` document; nothing scanned' }); continue; }
    extraText.set(x.path, x.text); collected.push({ path: x.path, detectors: tfstateDetectors });
  }
  const collectedSet = new Set(collected.map((c) => c.path));
  const text = (rel: string): string | undefined => {
    if (extraText.has(rel)) return extraText.get(rel);
    if (processed.has(rel)) return readText(root, rel, !collectedSet.has(rel));
    if (!textCache.has(rel)) textCache.set(rel, readText(root, rel, !collectedSet.has(rel)));
    return textCache.get(rel);
  };
  // Inline-ignore checks run per item; split each anchor file into lines once.
  const lineCache = new Map<string, string[] | undefined>();
  const lines = (rel: string): string[] | undefined => {
    if (!lineCache.has(rel)) { const t = text(rel); lineCache.set(rel, t === undefined ? undefined : splitLines(t)); }
    return lineCache.get(rel);
  };
  const warned = new Set<string>();
  const ctx = {
    readFile: text,
    listDir: (rel: string): string[] => {
      if (!inside(root, rel)) return [];
      try { return readdirSync(join(root, rel)); } catch { return []; }
    },
    warn: (file: string, message: string): void => {
      const k = `${file}\0${message}`;
      if (!warned.has(k)) { warned.add(k); errors.push({ file, message }); }
    },
  };

  let findings: Finding[] = [];
  for (const { path, detectors: ds } of collected) {
    const content = text(path);
    processed.add(path);
    textCache.delete(path);
    if (content === undefined) { errors.push({ file: path, message: 'Could not read file' }); continue; }
    const before = findings.length;
    for (const d of ds) {
      try {
        findings.push(...d.detect({ path, text: content }, ctx));
      } catch (e) {
        errors.push({ file: path, message: e instanceof Error ? e.message : String(e) });
      }
    }
    // Keep only the lines inline-ignore checks will need (files with findings anchored in them).
    for (let k = before; k < findings.length; k++) {
      if ((findings[k]!.anchor?.file ?? findings[k]!.file) === path) { lineCache.set(path, splitLines(content)); break; }
    }
  }

  findings = findings.flatMap((f) => {
    const product = f.product ?? catalog.resolve(f.ecosystem, f.name)?.name;
    if (product === undefined && f.optional) return [];
    return [product === undefined ? f : { ...f, product }];
  });
  findings = resolvePrecedence(findings);
  // Identical findings (e.g. two detectors, or one image reached twice) would share an item id: keep the first.
  // Anchored findings that read one written value from different places stay separate.
  const seen = new Set<string>();
  findings = findings.filter((f) => {
    const r = f.range;
    const a = f.anchor;
    const k = [f.file, r.start.line, r.start.character, r.end.line, r.end.character, f.product ?? `${f.ecosystem}:${f.name}`, f.version ?? f.rawVersion,
      a?.file ?? '', a?.range.start.line ?? '', a?.range.start.character ?? '', a?.range.end.line ?? '', a?.range.end.character ?? ''].join('\0');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const items = findings.map((f): InventoryItem => {
    const anchorFile = f.anchor?.file ?? f.file;
    const anchorRange = f.anchor?.range ?? f.range;
    const base = {
      detector: f.detector, ecosystem: f.ecosystem, name: f.name, rawVersion: f.rawVersion, source: f.source, context: f.context,
      file: f.file, range: f.range, anchorFile, anchorRange,
      ...(f.version !== undefined ? { version: f.version } : {}),
    };
    const product = f.product !== undefined ? catalog.get(f.product) : undefined;
    const release = product && f.version !== undefined ? matchCycle(product, f.version, catalog.codenames(product.name)) : undefined;
    let item: InventoryItem;
    if (!product || !release) {
      item = {
        id: `${anchorFile}:${anchorRange.start.line}:${f.product ?? f.name}:${f.version ?? f.rawVersion}`,
        ...base, tier: 'unknown',
        ...(f.product !== undefined ? { product: f.product } : {}),
        ...(product ? { productLabel: product.label, link: `https://endoflife.date/${product.name}` } : {}),
        message: unknownMessage(f.name, f.rawVersion, f.context, product !== undefined),
      };
    } else {
      const c = classify(release, today, config.tiers, f.extendedSupport ? { extendedSupport: f.extendedSupport } : {});
      const latest = c.tier === 'ok' ? undefined : latestSupported(product, today);
      item = {
        id: `${anchorFile}:${anchorRange.start.line}:${product.name}:${f.version ?? f.rawVersion}`,
        ...base, product: product.name, productLabel: product.label, cycle: release.name, releaseDate: release.releaseDate,
        ...(release.latest ? { latestPatch: release.latest.name } : {}),
        tier: c.tier,
        ...(c.kind !== undefined ? { kind: c.kind } : {}),
        ...(c.date !== undefined ? { date: c.date } : {}),
        ...(c.until !== undefined ? { until: c.until } : {}),
        ...(c.daysUntil !== undefined ? { daysUntil: c.daysUntil } : {}),
        ...(f.extendedSupport ? { extendedSupport: f.extendedSupport } : {}),
        message: formatMessage({
          product: product.name, cycle: release.name, source: f.source, context: f.context,
          ...(f.extendedSupport ? { extendedSupport: f.extendedSupport } : {}),
          ...(f.extendedSupportReason ? { extendedSupportReason: f.extendedSupportReason } : {}),
          release, classification: c, ...(latest ? { latest } : {}),
        }),
        link: `https://endoflife.date/${product.name}`,
        ...(latest ? { latest: { cycle: latest.name, eolFrom: latest.eolFrom } } : {}),
      };
    }
    const anchorLines = lines(anchorFile);
    if (anchorLines !== undefined && hasInlineIgnoreLines(anchorLines, anchorRange.start.line)) {
      item.ignoredBy = { kind: 'inline' };
    } else {
      const rule = matchIgnore({ file: anchorFile, ...(item.product !== undefined ? { product: item.product } : {}), ...(item.cycle !== undefined ? { cycle: item.cycle } : {}) }, config.ignore, today);
      if (rule) item.ignoredBy = { kind: 'config', index: rule.index, line: rule.line, hasReason: !!rule.reason };
    }
    return item;
  });

  // Ids name the anchor line, not the column: distinct findings sharing an id (same line, product and version)
  // get the anchor's start character appended, so ids stay unique while the common case keeps its plain id.
  const byId = new Map<string, InventoryItem[]>();
  for (const i of items) byId.set(i.id, [...(byId.get(i.id) ?? []), i]);
  const taken = new Set(items.map((i) => i.id));
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    taken.delete(id);
    for (const i of group) {
      let next = `${id}:${i.anchorRange.start.character}`;
      for (let n = 2; taken.has(next); n++) next = `${id}:${i.anchorRange.start.character}#${n}`;
      taken.add(next);
      i.id = next;
    }
  }

  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  items.sort((a, b) =>
    cmp(a.anchorFile, b.anchorFile) || a.anchorRange.start.line - b.anchorRange.start.line
    || cmp(a.file, b.file) || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character
    || cmp(a.id, b.id));
  const collectedPaths = new Set(collected.map((c) => c.path));
  const watch = [...textCache].filter(([k, v]) => v !== undefined && !collectedPaths.has(k)).map(([k]) => k).sort();
  return { items, errors, ...(watch.length > 0 ? { watch } : {}) };
}
