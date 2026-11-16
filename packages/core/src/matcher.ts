import type { Product, Release } from './types.js';

const DATED = /^(claude-.+)-\d{8}$/;

export function isLlmProduct(product: Product): boolean {
  return product.tags?.includes('llm') === true;
}

/** Exact lookup keys of an llm release: cycle name, OpenAI custom.aliases (comma-separated), undated Claude form. */
export function llmKeys(release: Release): { names: string[]; aliases: string[] } {
  const name = release.name.toLowerCase();
  const names = [name];
  const m = DATED.exec(name);
  if (m) names.push(m[1]!);
  const aliases = (release.custom?.['aliases'] ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => a !== '');
  return { names, aliases };
}

/** Spec section 9.1: llm products match model ids exactly (names, aliases, Claude dated/undated); no prefix fallback. */
function matchModel(releases: Release[], v: string): Release | undefined {
  const candidates = [v];
  const m = DATED.exec(v);
  if (m) candidates.push(m[1]!);
  for (const c of candidates) {
    const byName = releases.find((r) => r.name.toLowerCase() === c);
    if (byName) return byName;
  }
  for (const c of candidates) {
    const hit = releases.find((r) => { const k = llmKeys(r); return k.names.includes(c) || k.aliases.includes(c); });
    if (hit) return hit;
  }
  return undefined;
}

/** Spec section 4: map a detected version string to a release cycle of a product. */
export function matchCycle(product: Product, version: string, codenames: Record<string, string> = {}): Release | undefined {
  const v = version.trim().toLowerCase();
  if (v === '') return undefined;
  const releases = product.releases;
  if (isLlmProduct(product)) return matchModel(releases, v);

  const exact = releases.find((r) => r.name.toLowerCase() === v);
  if (exact) return exact;

  const byCodename = releases.find((r) => r.codename !== null && r.codename.split(/\s+/)[0]!.toLowerCase() === v);
  if (byCodename) return byCodename;
  const mapped = Object.entries(codenames).find(([k]) => k.toLowerCase() === v)?.[1];
  if (mapped !== undefined) {
    const viaMap = releases.find((r) => r.name.toLowerCase() === mapped.toLowerCase());
    if (viaMap) return viaMap;
  }

  let best: Release | undefined;
  for (const r of releases) {
    const n = r.name.toLowerCase();
    const boundary = v.length > n.length && '.-+'.includes(v[n.length]!);
    if (v.startsWith(n) && (v.length === n.length || boundary) && (!best || n.length > best.name.length)) best = r;
  }
  if (best) return best;

  if (v === 'latest' || v === 'stable') return releases[0];
  if (v === 'lts') return releases.find((r) => r.isLts && !r.isEol);
  return releases.find((r) => r.name.toLowerCase().startsWith(`${v}.`));
}
