import type { InventoryItem } from '@eol-scan/core';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decorationSpecs } from '../../src/decorations.js';

const TODAY = '2026-10-19';
const days = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const rng = (line: number) => ({ start: { line, character: 2 }, end: { line, character: 9 } });
function item(id: string, tier: InventoryItem['tier'], line: number, over: Partial<InventoryItem> = {}): InventoryItem {
  return {
    id, detector: 'd', ecosystem: 'node', name: 'n', rawVersion: '1', source: 'file', context: '', file: 'f', range: rng(line),
    anchorFile: 'f', anchorRange: rng(line), tier, message: 'm', ...over,
  } as InventoryItem;
}

const redPython38 = item('py', 'red', 3, { kind: 'eol', date: '2024-10-07' });
const yellowPg14 = item('pg', 'yellow', 5, { kind: 'eol', date: '2026-11-12', daysUntil: 24 });
const orangeNode22 = item('node', 'orange', 7, { kind: 'eoas', date: '2025-10-21' });
const ignoredItem = item('ig', 'red', 9, { kind: 'eol', date: '2024-01-01', ignoredBy: { kind: 'inline' } });
const okItem = item('ok', 'ok', 11, { date: '2030-01-01' });
const eossEks = item('eks', 'eoss', 15, { kind: 'eol', date: '2026-07-29', until: '2027-07-29' });
const unknownItem = item('un', 'unknown', 13);
const all = [redPython38, yellowPg14, orangeNode22, ignoredItem, okItem, unknownItem, eossEks];

describe('decorationSpecs', () => {
  it('fixture day counts', () => {
    expect(days('2024-10-07', TODAY)).toBe(742);
    expect(Math.round(742 / 365)).toBe(2);
    expect(days(TODAY, '2026-11-12')).toBe(24);
    expect(days('2025-10-21', TODAY)).toBe(363);
    expect(Math.round(363 / 30.44)).toBe(12);
  });

  it('one entry per non-ignored tiered item, anchored on the anchor line', () => {
    const s = decorationSpecs(all, TODAY, { inlineText: true });
    expect(s.red).toEqual([{ range: redPython38.anchorRange, after: '● EOL 2 years ago' }]);
    expect(s.yellow).toEqual([{ range: yellowPg14.anchorRange, after: '● EOL in 24 days' }]);
    expect(s.orange).toEqual([{ range: orangeNode22.anchorRange, after: '● Active support ended 12 months ago' }]);
    expect(s.eoss).toEqual([{ range: eossEks.anchorRange, after: '● Extended support only until 2027-07-29' }]);
  });

  it('eoss pre-warning says standard support ends in N days; yellow on eoes says extended support ends', () => {
    const pre = item('eks2', 'eoss', 17, { kind: 'eol', date: '2026-12-18', until: '2027-12-18', daysUntil: 60 });
    const y = item('eks3', 'yellow', 19, { kind: 'eoes', date: '2026-11-15', daysUntil: 27 });
    const s = decorationSpecs([pre, y], TODAY, { inlineText: true });
    expect(s.eoss).toEqual([{ range: pre.anchorRange, after: '● Standard support ends in 60 days' }]);
    expect(s.yellow).toEqual([{ range: y.anchorRange, after: '● Extended support ends in 27 days' }]);
  });

  it('inlineText off gives the same ranges and no after key', () => {
    const on = decorationSpecs(all, TODAY, { inlineText: true });
    const off = decorationSpecs(all, TODAY, { inlineText: false });
    expect(off.red).toEqual([{ range: rng(3) }]);
    for (const t of ['red', 'yellow', 'orange', 'eoss'] as const) {
      expect(off[t].map((e) => e.range)).toEqual(on[t].map((e) => e.range));
      for (const e of off[t]) expect('after' in e).toBe(false);
    }
  });
});

describe('dot icons', () => {
  it.each([['red', '#e51400'], ['orange', '#f48c06'], ['yellow', '#e5c400'], ['eoss', '#a371f7']])('%s dot exists with its colour', (tier, colour) => {
    const svg = readFileSync(fileURLToPath(new URL(`../../media/dot-${tier}.svg`, import.meta.url)), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain(colour);
  });
});
