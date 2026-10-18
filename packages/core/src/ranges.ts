import { minVersion, validRange } from 'semver';

export type RangeFlavor = 'npm' | 'pep440' | 'ruby' | 'composer';

function compareSegments(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Lowest version a range admits, or undefined when it has no lower bound (or cannot be parsed). */
export function lowerBound(range: string, flavor: RangeFlavor): string | undefined {
  if (flavor === 'npm') {
    try {
      if (validRange(range) === null) return undefined;
      const min = minVersion(range)?.version;
      if (min === undefined) return undefined;
      // semver reports 0.0.0 for '*' and upper-bound-only ranges; treat as no lower bound unless a 0 was written.
      return min === '0.0.0' && !/0/.test(range) ? undefined : min;
    } catch {
      return undefined;
    }
  }
  const normalised = range.replace(/(>=|<=|~>|~=|==|!=|[<>^~=])\s+/g, '$1');
  let best: { segs: number[]; text: string } | undefined;
  for (const alt of normalised.split(/\|\|?/)) {
    for (const clause of alt.split(/[,\s]+/)) {
      if (clause === '' || /^(<|!=)/.test(clause)) continue;
      if (!/^(>=|>|~=|~>|\^|~|==|=)?v?\d/.test(clause)) continue;
      const m = /\d+(?:\.\d+)*/.exec(clause);
      if (!m) continue;
      const segs = m[0].split('.').map(Number);
      if (!best || compareSegments(segs, best.segs) < 0) best = { segs, text: m[0] };
    }
  }
  return best?.text;
}
