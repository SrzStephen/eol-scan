import type { Finding } from '../detectors/types.js';

const RANK: Partial<Record<Finding['source'], number>> = { lock: 3, versionfile: 2, range: 1 };

function dirname(file: string): string {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

/** Per (product, directory): keep only the top-ranked of lock > versionfile > range. Other sources are always kept. */
export function resolvePrecedence(findings: Finding[]): Finding[] {
  const key = (f: Finding): string => `${f.product ?? `${f.ecosystem}:${f.name}`}\0${dirname(f.file)}`;
  const best = new Map<string, number>();
  for (const f of findings) {
    const r = RANK[f.source];
    if (r === undefined) continue;
    const k = key(f);
    if (r > (best.get(k) ?? 0)) best.set(k, r);
  }
  return findings.filter((f) => {
    const r = RANK[f.source];
    return r === undefined || r === best.get(key(f));
  });
}
