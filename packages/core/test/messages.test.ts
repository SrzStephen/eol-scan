import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCatalog } from '../src/catalog.js';
import { classify } from '../src/classify.js';
import { formatMessage, latestSupported, unknownMessage } from '../src/messages.js';
import { matchCycle } from '../src/matcher.js';
import type { Release, Source, TierConfig } from '../src/types.js';

const cat = buildCatalog(JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url)), 'utf8')));
const T = '2026-10-19';
const tiers: TierConfig = {
  red: { enabled: true, severity: 'error' },
  yellow: { enabled: true, severity: 'warning', days: 30 },
  orange: { enabled: true, severity: 'information' },
  eoss: { enabled: true, severity: 'warning', days: 90 },
};
function msg(p: string, c: string, source: Source, context: string): string {
  const product = cat.get(p)!;
  const release = matchCycle(product, c)!;
  return formatMessage({ product: p, cycle: c, source, context, release, classification: classify(release, T, tiers), latest: latestSupported(product, T) });
}

it('red', () => expect(msg('python', '3.8', 'image', 'Dockerfile FROM python:3.8-slim')).toBe(
  'python 3.8 reached end of life on 2024-10-07 (Dockerfile FROM python:3.8-slim). Latest supported: 3.15 (until 2031-10-31).'));
it('yellow', () => expect(msg('postgresql', '14', 'image', 'docker-compose.yml image postgres:14')).toBe(
  'postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker-compose.yml image postgres:14). Latest supported: 18 (until 2030-11-14).'));
it('orange', () => expect(msg('nodejs', '22', 'versionfile', '.nvmrc 22')).toBe(
  'nodejs 22 active support ended on 2025-10-21; security fixes only until 2027-04-30 (.nvmrc 22). Latest supported: 26 (until 2029-04-30).'));
it('range red', () => expect(msg('python', '3.8', 'range', 'pyproject.toml requires-python >=3.8')).toBe(
  'allows python 3.8, which reached end of life on 2024-10-07 (pyproject.toml requires-python >=3.8). Latest supported: 3.15 (until 2031-10-31).'));
it('range orange', () => expect(msg('nodejs', '22', 'range', 'package.json engines.node >=22')).toBe(
  'allows nodejs 22, whose active support ended on 2025-10-21; security fixes only until 2027-04-30 (package.json engines.node >=22). Latest supported: 26 (until 2029-04-30).'));
it('day wording', () => {
  const release: Release = { name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: false, eolFrom: '2026-10-20', isMaintained: true, latest: null };
  const m = formatMessage({ product: 'x', cycle: '1', source: 'image', context: 'ctx', release, classification: classify(release, T, tiers) });
  expect(m).toContain('(in 1 day)');
  expect(m).toBe('x 1 reaches end of life on 2026-10-20 (in 1 day) (ctx).');
});
it('null dates', () => {
  const base: Release = { name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: true, eolFrom: null, isMaintained: false, latest: null };
  const red = formatMessage({ product: 'x', cycle: '1', source: 'image', context: 'c', release: base, classification: classify(base, T, tiers) });
  expect(red).toBe('x 1 has reached end of life (c).');
  const o1: Release = { ...base, isEol: false, isEoas: true, eoasFrom: null };
  expect(formatMessage({ product: 'x', cycle: '1', source: 'image', context: 'c', release: o1, classification: classify(o1, T, tiers) }))
    .toBe('x 1 active support has ended; security fixes only (c).');
});
it('latest omitted or without eolFrom', () => {
  const r: Release = { name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: true, eolFrom: '2024-01-01', isMaintained: false, latest: null };
  const input = { product: 'x', cycle: '1', source: 'image' as Source, context: 'c', release: r, classification: classify(r, T, tiers) };
  expect(formatMessage(input)).toBe('x 1 reached end of life on 2024-01-01 (c).');
  expect(formatMessage({ ...input, latest: { ...r, name: '9', isEol: false, eolFrom: null } })).toBe('x 1 reached end of life on 2024-01-01 (c). Latest supported: 9.');
});
it('orange with null eolFrom omits until', () => {
  const r: Release = { name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: false, eolFrom: null, isEoas: true, eoasFrom: '2025-01-01', isMaintained: true, latest: null };
  expect(formatMessage({ product: 'x', cycle: '1', source: 'image', context: 'c', release: r, classification: classify(r, T, tiers) }))
    .toBe('x 1 active support ended on 2025-01-01; security fixes only (c).');
});
it('unknown', () => {
  expect(unknownMessage('python', '9.9', 'Dockerfile FROM python:9.9', true)).toBe('Could not match python 9.9 to an endoflife.date release (Dockerfile FROM python:9.9).');
  expect(unknownMessage('myimage', '1.0', 'Dockerfile FROM myimage:1.0', false)).toBe('myimage is not tracked by endoflife.date (Dockerfile FROM myimage:1.0).');
});

describe('eoss messages', () => {
  const r = (p: Partial<Release>): Release => ({ name: '1.33', codename: null, label: '1.33', releaseDate: '2025-05-29', isLts: false, isEol: false, eolFrom: '2026-07-29', eoesFrom: '2027-07-29', isMaintained: true, latest: null, ...p });
  const m = (release: Release, extra: Partial<Parameters<typeof formatMessage>[0]> = {}): string =>
    formatMessage({ product: 'amazon-eks', cycle: '1.33', source: 'iac', context: 'main.tf version 1.33', release, classification: classify(release, T, tiers, extra.extendedSupport ? { extendedSupport: extra.extendedSupport } : {}), ...extra });
  it('names both dates when in extended support', () => expect(m(r({ isEol: true }))).toBe(
    'amazon-eks 1.33 standard support ended on 2026-07-29; extended (paid) support until 2027-07-29 (main.tf version 1.33).'));
  it('pre-warning names days until standard support ends', () => expect(m(r({ eolFrom: '2026-12-18', eoesFrom: '2027-12-18' }))).toBe(
    'amazon-eks 1.33 standard support ends on 2026-12-18 (in 60 days); extended (paid) support until 2027-12-18 (main.tf version 1.33).'));
  it('yellow on the extended-support date says extended support ends', () => {
    const rel = r({ eolFrom: '2026-11-05', eoesFrom: '2026-11-15' });
    const c = classify(rel, T, { ...tiers, eoss: { ...tiers.eoss, days: 10 } });
    expect(formatMessage({ product: 'amazon-eks', cycle: '1.33', source: 'iac', context: 'ctx', release: rel, classification: c })).toBe(
      'amazon-eks 1.33 extended support ends on 2026-11-15 (in 27 days) (ctx).');
  });
  it('red after extended support', () => expect(m(r({ isEol: true, eoesFrom: '2026-01-01' }))).toBe(
    'amazon-eks 1.33 extended support ended on 2026-01-01 (main.tf version 1.33).'));
  it('declined names the reason', () => expect(m(r({ isEol: true }), { extendedSupport: 'declined', extendedSupportReason: 'upgrade_policy.support_type = STANDARD' })).toBe(
    'amazon-eks 1.33 reached end of life on 2026-07-29; extended support declined via upgrade_policy.support_type = STANDARD (main.tf version 1.33).'));
});

describe('llm replacement', () => {
  const m = (p: string, c: string) => {
    const product = cat.get(p)!; const release = matchCycle(product, c)!;
    return formatMessage({ product: p, cycle: release.name, source: 'code', context: 'app.py', release, classification: classify(release, T, tiers) });
  };
  it('single id appended', () => expect(m('claude', 'claude-sonnet-4-5')).toContain('Replace with claude-sonnet-5-5.'));
  it('N/A omitted', () => expect(m('claude', 'claude-opus-4-8')).not.toContain('Replace with'));
  it('free text omitted', () => expect(m('openai-api-models', 'gpt-image-1.5')).not.toContain('Replace with'));
  it('dash omitted', () => expect(m('openai-api-models', 'sora-2')).not.toContain('Replace with'));
});
