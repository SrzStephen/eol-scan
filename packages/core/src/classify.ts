import { daysBetween } from './dates.js';
import type { Classification, Release, TierConfig } from './types.js';

/** Spec section 2: red -> yellow -> orange, first match wins; a disabled match yields ok. */
export function classify(release: Release, today: string, tiers: TierConfig): Classification {
  const eol = release.eolFrom;
  if (release.isEol || (eol !== null && eol <= today)) {
    if (!tiers.red.enabled) return { tier: 'ok' };
    return eol !== null ? { tier: 'red', kind: 'eol', date: eol } : { tier: 'red', kind: 'eol' };
  }
  if (eol !== null) {
    const daysUntil = daysBetween(today, eol);
    if (daysUntil <= tiers.yellow.days) {
      if (!tiers.yellow.enabled) return { tier: 'ok' };
      return { tier: 'yellow', kind: 'eol', date: eol, daysUntil };
    }
  }
  const eoas = release.eoasFrom ?? null;
  if (release.isEoas === true || (eoas !== null && eoas <= today)) {
    if (!tiers.orange.enabled) return { tier: 'ok' };
    return eoas !== null ? { tier: 'orange', kind: 'eoas', date: eoas } : { tier: 'orange', kind: 'eoas' };
  }
  return { tier: 'ok' };
}
