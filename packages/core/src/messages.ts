import { classify } from './classify.js';
import { DEFAULT_CONFIG } from './config/defaults.js';
import type { Classification, ExtendedSupport, Product, Release, Source } from './types.js';

export interface MessageInput {
  product: string; cycle: string; source: Source; context: string;
  release: Release; classification: Classification; latest?: Release;
  extendedSupport?: ExtendedSupport; extendedSupportReason?: string;
}

const DEFAULT_TIERS = DEFAULT_CONFIG.tiers;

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
    let verb = c.kind === 'eoes'
      ? (c.date !== undefined ? `extended support ended on ${c.date}` : 'extended support has ended')
      : (c.date !== undefined ? `reached end of life on ${c.date}` : 'has reached end of life');
    if (c.kind === 'eol' && m.extendedSupport === 'declined' && m.extendedSupportReason) verb += `; extended support declined via ${m.extendedSupportReason}`;
    body = range ? `${lead}which ${verb}` : `${lead}${verb}`;
  } else if (c.tier === 'eoss') {
    const n = c.daysUntil;
    const std = n !== undefined
      ? `standard support ends on ${c.date} (in ${n} ${n === 1 ? 'day' : 'days'})`
      : (c.date !== undefined ? `standard support ended on ${c.date}` : 'standard support has ended');
    const verb = `${std}; extended (paid) support until ${c.until}`;
    body = range ? `${lead}whose ${verb}` : `${lead}${verb}`;
  } else if (c.tier === 'yellow') {
    const n = c.daysUntil ?? 0;
    const verb = `${c.kind === 'eoes' ? 'extended support ends' : 'reaches end of life'} on ${c.date} (in ${n} ${n === 1 ? 'day' : 'days'})`;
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
  const rep = release.custom?.['recommendedReplacement']?.trim();
  // Only a single model id is actionable; "N/A", dashes and free text ("a or b") are omitted.
  if (rep && /^[a-z0-9][a-z0-9._:/-]*$/i.test(rep) && /[a-z]/i.test(rep) && !/^n\/a$/i.test(rep)) out += ` Replace with ${rep}.`;
  return out;
}

export function unknownMessage(name: string, rawVersion: string, context: string, productKnown: boolean): string {
  return productKnown
    ? `Could not match ${name} ${rawVersion} to an endoflife.date release (${context}).`
    : `${name} is not tracked by endoflife.date (${context}).`;
}
