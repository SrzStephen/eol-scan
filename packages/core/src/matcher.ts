import type { Product, Release } from './types.js';

/** Spec section 4: map a detected version string to a release cycle of a product. */
export function matchCycle(product: Product, version: string, codenames: Record<string, string> = {}): Release | undefined {
  const v = version.trim().toLowerCase();
  if (v === '') return undefined;
  const releases = product.releases;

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
