import { Range, minVersion, validRange } from 'semver';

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
      // minVersion reports 0.0.0 for '*' and upper-bound-only ranges ('<10', '<=20'), which have no
      // real lower bound. Decide from the parsed comparators: some comparator must be a non-ANY
      // one with an operator other than '<' / '<=' (semver normalises '>=0.0.0' to ANY and '0.x'
      // to '<1.0.0-0', so those explicit-zero lower bounds are recognised from the text instead, looking only at clauses that do not start with '<' or '<=').
      const hasLower = new Range(range).set.some((comps) =>
        comps.some((c) => c.value !== '' && c.operator !== '<' && c.operator !== '<='));
      const explicitZero = range.replace(/(>=|<=|[<>=^~])\s+/g, '$1').split(/\|\||\s+/)
        .some((cl) => !cl.startsWith('<') && /^(>=|=|\^|~)?v?0(\.(0|x|\*|X))*$/.test(cl));
      if (!hasLower && !explicitZero) return undefined;
      return minVersion(range)?.version;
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
