import { classify } from './classify.js';
import type { Classification, Product, Release, Source, TierConfig } from './types.js';

export interface MessageInput {
  product: string; cycle: string; source: Source; context: string;
  release: Release; classification: Classification; latest?: Release;
}

const DEFAULT_TIERS: TierConfig = {
  red: { enabled: true, severity: 'error' },
  yellow: { enabled: true, severity: 'warning', days: 30 },
  orange: { enabled: true, severity: 'information' },
};

/** Newest release classified ok with every tier enabled at defaults. */
export function latestSupported(product: Product, today: string): Release | undefined {
  return product.releases.find((r) => classify(r, today, DEFAULT_TIERS).tier === 'ok');
}

export function formatMessage(m: MessageInput): string {
  const { release, classification: c } = m;
  const subject = `${m.product} ${m.cycle}`;
  const range = m.source === 'range';
  const lead = range ? `allows ${subject}, ` : `${subject} `;
  let body: string;
  if (c.tier === 'red') {
    const verb = c.date !== undefined ? `reached end of life on ${c.date}` : 'has reached end of life';
    body = range ? `${lead}which ${verb}` : `${lead}${verb}`;
  } else if (c.tier === 'yellow') {
    const n = c.daysUntil ?? 0;
    const verb = `reaches end of life on ${c.date} (in ${n} ${n === 1 ? 'day' : 'days'})`;
    body = range ? `${lead}which ${verb}` : `${lead}${verb}`;
  } else if (c.tier === 'orange') {
    const ended = c.date !== undefined ? `active support ended on ${c.date}` : 'active support has ended';
    const until = release.eolFrom !== null ? ` until ${release.eolFrom}` : '';
    body = `${range ? `${lead}whose ` : lead}${ended}; security fixes only${until}`;
  } else {
    body = `${subject} is supported`;
  }
  let out = `${body} (${m.context}).`;
  if (m.latest) {
    out += ` Latest supported: ${m.latest.name}${m.latest.eolFrom !== null ? ` (until ${m.latest.eolFrom})` : ''}.`;
  }
  return out;
}

export function unknownMessage(name: string, rawVersion: string, context: string, productKnown: boolean): string {
  return productKnown
    ? `Could not match ${name} ${rawVersion} to an endoflife.date release (${context}).`
    : `${name} is not tracked by endoflife.date (${context}).`;
}
