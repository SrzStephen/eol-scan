import { describe, expect, it } from 'vitest';
import { classify } from '../src/classify.js';
import type { Release, TierConfig } from '../src/types.js';

const T = '2026-10-19';
const tiers: TierConfig = { red: { enabled: true, severity: 'error' }, yellow: { enabled: true, severity: 'warning', days: 30 }, orange: { enabled: true, severity: 'information' }, eoss: { enabled: true, severity: 'warning', days: 90 } };
const rel = (p: Partial<Release>): Release => ({ name: 'x', codename: null, label: 'x', releaseDate: '2020-01-01', isLts: false, isEol: false, eolFrom: null, isMaintained: true, latest: null, ...p });

it.each([
  ['isEol true',                rel({ isEol: true, eolFrom: '2024-10-07' }),              { tier: 'red', kind: 'eol', date: '2024-10-07' }],
  ['eol date reached today',    rel({ eolFrom: '2026-10-19' }),                            { tier: 'red', kind: 'eol', date: '2026-10-19' }],
  ['isEol true with null date', rel({ isEol: true, eolFrom: null }),                       { tier: 'red', kind: 'eol' }],
  ['eol + eoas both past',      rel({ isEol: true, eolFrom: '2024-10-07', isEoas: true, eoasFrom: '2021-05-03' }), { tier: 'red', kind: 'eol', date: '2024-10-07' }],
  ['eol in 24 days',            rel({ eolFrom: '2026-11-12' }),                            { tier: 'yellow', kind: 'eol', date: '2026-11-12', daysUntil: 24 }],
  ['eol in exactly 30 days',    rel({ eolFrom: '2026-11-18' }),                            { tier: 'yellow', kind: 'eol', date: '2026-11-18', daysUntil: 30 }],
  ['eol in 31 days, no eoas',   rel({ eolFrom: '2026-11-19' }),                            { tier: 'ok' }],
  ['yellow beats orange',       rel({ eolFrom: '2026-11-12', isEoas: true, eoasFrom: '2024-01-01' }), { tier: 'yellow', kind: 'eol', date: '2026-11-12', daysUntil: 24 }],
  ['eoas past, eol far',        rel({ eolFrom: '2027-04-30', isEoas: true, eoasFrom: '2025-10-21' }), { tier: 'orange', kind: 'eoas', date: '2025-10-21' }],
  ['eoas date reached today',   rel({ eolFrom: '2029-10-31', eoasFrom: '2026-10-19' }),    { tier: 'orange', kind: 'eoas', date: '2026-10-19' }],
  ['eoas within 30d is not yellow', rel({ eolFrom: '2030-01-01', isEoas: false, eoasFrom: '2026-11-01' }), { tier: 'ok' }],
  ['no eoas fields',            rel({ eolFrom: '2030-01-01' }),                            { tier: 'ok' }],
  ['null eol, not eol',         rel({ eolFrom: null, isEol: false }),                      { tier: 'ok' }],
])('%s', (_n, r, expected) => expect(classify(r, T, tiers)).toEqual(expected));

it('disabled tier yields ok, not demotion', () => {
  const off = { ...tiers, red: { ...tiers.red, enabled: false } };
  expect(classify(rel({ isEol: true, eolFrom: '2024-10-07', isEoas: true, eoasFrom: '2021-01-01' }), T, off)).toEqual({ tier: 'ok' });
  const yOff = { ...tiers, yellow: { ...tiers.yellow, enabled: false } };
  expect(classify(rel({ eolFrom: '2026-11-12', isEoas: true, eoasFrom: '2024-01-01' }), T, yOff)).toEqual({ tier: 'ok' });
});
it('respects custom yellow days', () => {
  expect(classify(rel({ eolFrom: '2027-01-01' }), T, { ...tiers, yellow: { ...tiers.yellow, days: 90 } }).tier).toBe('yellow');
});

describe('eoss (paid extended support)', () => {
  const eks = (p: Partial<Release> = {}): Release => rel({ isEol: true, eolFrom: '2026-07-29', isEoes: false, eoesFrom: '2027-07-29', ...p });
  it('standard support ended, extended support continues -> eoss', () =>
    expect(classify(eks(), T, tiers)).toEqual({ tier: 'eoss', kind: 'eol', date: '2026-07-29', until: '2027-07-29' }));
  it('extended support ended -> red eoes', () =>
    expect(classify(eks({ eoesFrom: '2026-01-01' }), T, tiers)).toEqual({ tier: 'red', kind: 'eoes', date: '2026-01-01' }));
  it('isEoes true with null date -> red eoes', () =>
    expect(classify(eks({ isEoes: true, eoesFrom: null }), T, tiers)).toEqual({ tier: 'red', kind: 'eoes' }));
  it('no eoesFrom -> red as before', () =>
    expect(classify(rel({ isEol: true, eolFrom: '2026-07-29' }), T, tiers)).toEqual({ tier: 'red', kind: 'eol', date: '2026-07-29' }));
  it('declined extended support -> red at eol', () =>
    expect(classify(eks(), T, tiers, { extendedSupport: 'declined' })).toEqual({ tier: 'red', kind: 'eol', date: '2026-07-29' }));
  it('eoss disabled restores red, not ok', () =>
    expect(classify(eks(), T, { ...tiers, eoss: { ...tiers.eoss, enabled: false } })).toEqual({ tier: 'red', kind: 'eol', date: '2026-07-29' }));
  it('standard support ends within eoss.days -> eoss pre-warning', () =>
    expect(classify(rel({ eolFrom: '2026-12-18', eoesFrom: '2027-12-18' }), T, tiers)).toEqual({ tier: 'eoss', kind: 'eol', date: '2026-12-18', until: '2027-12-18', daysUntil: 60 }));
  it('pre-warning not raised when extended support declined; falls to yellow window', () => {
    expect(classify(rel({ eolFrom: '2026-12-18', eoesFrom: '2027-12-18' }), T, tiers, { extendedSupport: 'declined' })).toEqual({ tier: 'ok' });
    expect(classify(rel({ eolFrom: '2026-11-12', eoesFrom: '2027-12-18' }), T, tiers, { extendedSupport: 'declined' })).toEqual({ tier: 'yellow', kind: 'eol', date: '2026-11-12', daysUntil: 24 });
  });
  it('yellow uses eoesFrom when extended support applies (eoss.days < yellow.days)', () => {
    const short = { ...tiers, eoss: { ...tiers.eoss, days: 10 } };
    expect(classify(rel({ eolFrom: '2026-11-05', eoesFrom: '2026-11-15' }), T, short)).toEqual({ tier: 'yellow', kind: 'eoes', date: '2026-11-15', daysUntil: 27 });
    expect(classify(rel({ eolFrom: '2026-11-12', eoesFrom: '2027-12-18' }), T, short)).toEqual({ tier: 'ok' });
    expect(classify(rel({ eolFrom: '2026-11-12', eoesFrom: '2027-12-18' }), T, short, { extendedSupport: 'declined' })).toMatchObject({ tier: 'yellow', kind: 'eol' });
  });
  it('eoss outranks yellow even when extended support ends soon', () =>
    expect(classify(eks({ eoesFrom: '2026-11-01' }), T, tiers).tier).toBe('eoss'));
});
