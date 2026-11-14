import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildCatalog } from '../src/catalog.js';
import { classify } from '../src/classify.js';
import { formatMessage, latestSupported, unknownMessage } from '../src/messages.js';
import { matchCycle } from '../src/matcher.js';
import type { Release, Source, TierConfig } from '../src/types.js';

const cat = buildCatalog(JSON.parse(readFileSync(fileURLToPath(new URL('../../../fixtures/catalog.json', import.meta.url)), 'utf8')));
const T = '2026-10-19';
const tiers: TierConfig = {
  red: { enabled: true, severity: 'error' },
  yellow: { enabled: true, severity: 'warning', days: 30 },
  orange: { enabled: true, severity: 'information' },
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
