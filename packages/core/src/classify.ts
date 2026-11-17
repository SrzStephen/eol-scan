import { daysBetween } from './dates.js';
import type { Classification, ExtendedSupport, Release, TierConfig } from './types.js';

export interface ClassifyOptions { extendedSupport?: ExtendedSupport }

/**
 * red -> eoss -> yellow -> orange, first match wins; a disabled match yields ok.
 * eoss: standard support (eol) has ended or ends within `eoss.days`, and paid extended support
 * (eoes) continues. When eoss is disabled or extended support is declined, those releases fall
 * back to the eol rules (red), so disabling eoss restores the previous behaviour.
 */
export function classify(release: Release, today: string, tiers: TierConfig, opts: ClassifyOptions = {}): Classification {
  const eol = release.eolFrom;
  const eoes = release.eoesFrom ?? null;
  const eoesReached = release.isEoes === true || (eoes !== null && eoes <= today);
  const extended = eoes !== null && !eoesReached && opts.extendedSupport !== 'declined' && tiers.eoss.enabled;
  const red = (c: Classification): Classification => (tiers.red.enabled ? c : { tier: 'ok' });
  if (release.isEol || (eol !== null && eol <= today)) {
    if (extended) return eol !== null ? { tier: 'eoss', kind: 'eol', date: eol, until: eoes } : { tier: 'eoss', kind: 'eol', until: eoes };
    if (eoesReached && opts.extendedSupport !== 'declined') return red(eoes !== null ? { tier: 'red', kind: 'eoes', date: eoes } : { tier: 'red', kind: 'eoes' });
    return red(eol !== null ? { tier: 'red', kind: 'eol', date: eol } : { tier: 'red', kind: 'eol' });
  }
  if (eol !== null) {
    const daysUntil = daysBetween(today, eol);
    if (extended && daysUntil <= tiers.eoss.days) return { tier: 'eoss', kind: 'eol', date: eol, until: eoes, daysUntil };
    if (extended) {
      // Support really ends at eoesFrom: the yellow window counts down to that date (spec 2.2).
      const toEoes = daysBetween(today, eoes);
      if (toEoes <= tiers.yellow.days) return tiers.yellow.enabled ? { tier: 'yellow', kind: 'eoes', date: eoes, daysUntil: toEoes } : { tier: 'ok' };
    } else if (daysUntil <= tiers.yellow.days) {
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
