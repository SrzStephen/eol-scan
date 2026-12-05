import type { InventoryItem, InventoryPayload } from '@eol-scan/core';
import { describe, expect, it } from 'vitest';
import { InventoryStore } from '../../src/inventory-store.js';
import { EolTreeProvider, ageString, badgeFor, buildTree, footerText, itemLabel, upgradeSuggestion, viewMessage, type GroupBy, type Node } from '../../src/tree.js';

const rng = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 5 } });
function item(id: string, tier: InventoryItem['tier'], over: Partial<InventoryItem> = {}): InventoryItem {
  const line = over.anchorRange?.start.line ?? 0;
  return {
    id, detector: 'd', ecosystem: 'node', name: 'node', rawVersion: '20', source: 'file', context: '', file: 'package.json', range: rng(line),
    anchorFile: 'package.json', anchorRange: rng(line), tier, message: 'm', ...over,
  } as InventoryItem;
}
const catalog = { stale: false };
const single = (items: InventoryItem[]): InventoryPayload => ({ folders: [{ uri: 'file:///a', name: 'a', errors: [], items }], catalog });
const labels = (nodes: Node[]) => nodes.map((n) => (n.kind === 'group' ? n.label : n.kind === 'folder' ? n.name : n.item.id));

const redPython38 = item('py', 'red', {
  name: 'python', rawVersion: '3.8', product: 'python', cycle: '3.8', anchorFile: 'Dockerfile', releaseDate: '2019-10-14',
  latestPatch: '3.8.20', kind: 'eol', date: '2024-10-07', link: 'https://endoflife.date/python',
  latest: { cycle: '3.13', eolFrom: '2029-10-31' },
});

describe('buildTree', () => {
  it('status grouping order and counts; Supported and Unrecognised collapsed', () => {
    const items = [
      ...[1, 2].map((i) => item(`r${i}`, 'red')), item('e1', 'eoss'), ...[1, 2].map((i) => item(`y${i}`, 'yellow')), item('o1', 'orange'),
      ...Array.from({ length: 9 }, (_, i) => item(`ok${i}`, 'ok')), ...[1, 2, 3].map((i) => item(`u${i}`, 'unknown')),
    ];
    const m = buildTree(single(items), 'status');
    expect(m.roots.map((n) => n.kind === 'group' && [n.label, n.count])).toEqual([
      ['End of life', 2], ['Extended support only', 1], ['Expiring soon', 2], ['Active support ended', 1], ['Supported', 9], ['Unrecognised', 3]]);
    expect(m.roots.map((n) => n.kind === 'group' && n.tier)).toEqual(['red', 'eoss', 'yellow', 'orange', 'ok', 'unknown']);
    expect(m.roots.map((n) => n.kind === 'group' && !!n.collapsed)).toEqual([false, false, false, false, true, true]);
    expect(labels(m.children(m.roots[0]!))).toEqual(['r1', 'r2']);
  });

  it('ignored items appear under an "Ignored" group at the end', () => {
    const m = buildTree(single([item('r', 'red'), item('i', 'red', { ignoredBy: { kind: 'inline' } }), item('ok', 'ok')]), 'status');
    expect(labels(m.roots)).toEqual(['End of life', 'Supported', 'Ignored']);
    const last = m.roots[2]!;
    expect(last.kind === 'group' && last.count).toBe(1);
    expect(labels(m.children(last))).toEqual(['i']);
    expect(labels(m.children(m.roots[0]!))).toEqual(['r']);
  });

  it('empty groups are omitted', () => {
    const m = buildTree(single([item('r', 'red'), item('o', 'orange'), item('u', 'unknown')]), 'status');
    expect(labels(m.roots)).toEqual(['End of life', 'Active support ended', 'Unrecognised']);
    expect(labels(buildTree(single([]), 'status').roots)).toEqual([]);
  });

  it('multi-root adds a folder level', () => {
    const m = buildTree({
      folders: [
        { uri: 'file:///a', name: 'a', errors: [], items: [item('a1', 'red'), item('a2', 'ok')] },
        { uri: 'file:///b', name: 'b', errors: [], items: [item('b1', 'yellow')] },
      ], catalog,
    }, 'status');
    expect(labels(m.roots)).toEqual(['a', 'b']);
    expect(m.roots.every((n) => n.kind === 'folder')).toBe(true);
    expect(labels(m.children(m.roots[0]!))).toEqual(['End of life', 'Supported']);
    expect(labels(m.children(m.roots[1]!))).toEqual(['Expiring soon']);
    const g = m.children(m.roots[1]!)[0]!;
    expect(m.children(g).map((n) => n.kind === 'item' && n.folderUri)).toEqual(['file:///b']);
  });

  it('file grouping: file nodes sorted, items by line', () => {
    const m = buildTree(single([
      item('z5', 'red', { anchorFile: 'z.txt', anchorRange: rng(5) }),
      item('a9', 'ok', { anchorFile: 'a/Dockerfile', anchorRange: rng(9) }),
      item('a2', 'yellow', { anchorFile: 'a/Dockerfile', anchorRange: rng(2) }),
      item('z1', 'red', { anchorFile: 'z.txt', anchorRange: rng(1) }),
    ]), 'file');
    expect(labels(m.roots)).toEqual(['a/Dockerfile', 'z.txt']);
    expect(labels(m.children(m.roots[0]!))).toEqual(['a2', 'a9']);
    expect(labels(m.children(m.roots[1]!))).toEqual(['z1', 'z5']);
  });

  it('product grouping', () => {
    const m = buildTree(single([
      item('n', 'red', { product: 'nodejs', name: 'node' }), item('p', 'red', { product: 'python', name: 'python', anchorFile: 'z' }),
      item('d', 'ok', { product: 'debian', name: 'debian' }), item('p2', 'ok', { product: 'python', name: 'python', anchorFile: 'a', anchorRange: rng(3) }),
    ]), 'product');
    expect(labels(m.roots)).toEqual(['debian', 'nodejs', 'python']);
    expect(m.roots.map((n) => n.kind === 'group' && n.count)).toEqual([1, 1, 2]);
    expect(labels(m.children(m.roots[2]!))).toEqual(['p2', 'p']);
  });
});

describe('itemLabel', () => {
  it('red python 3.8', () => {
    expect(itemLabel(redPython38, 'status', '2026-10-19')).toEqual({
      label: 'python 3.8', description: 'Dockerfile:1 · EOL 2024-10-07 (2 years ago)',
      tooltip: expect.stringContaining('Latest patch: 3.8.20'),
    });
    const t = itemLabel(redPython38, 'status', '2026-10-19').tooltip;
    expect(t).toContain('Released 2019-10-14');
    expect(t).toContain('Latest supported: 3.13 (supported until 2029-10-31)');
    expect(t).not.toContain('Upgrade:');
    expect(t).toContain('[endoflife.date](https://endoflife.date/python)');
  });
  it('other tiers', () => {
    expect(itemLabel(item('y', 'yellow', { date: '2026-10-29', daysUntil: 10 }), 'status', '2026-10-19').description)
      .toBe('package.json:1 · EOL 2026-10-29 (in 10 days)');
    expect(itemLabel(item('y2', 'yellow', { kind: 'eoes', date: '2026-10-29', daysUntil: 10 }), 'status', '2026-10-19').description)
      .toBe('package.json:1 · Extended support ends 2026-10-29 (in 10 days)');
    expect(itemLabel(item('o', 'orange', { kind: 'eoas', date: '2026-01-01' }), 'status', '2026-10-19').description)
      .toBe('package.json:1 · Active support ended 2026-01-01');
    expect(itemLabel(item('e', 'eoss', { date: '2026-07-29', until: '2027-07-29' }), 'status', '2026-10-19').description)
      .toBe('package.json:1 · Standard support ended 2026-07-29 · extended until 2027-07-29');
    expect(itemLabel(item('e2', 'eoss', { date: '2026-12-18', until: '2027-12-18', daysUntil: 60 }), 'status', '2026-10-19').description)
      .toBe('package.json:1 · Standard support ends 2026-12-18 (in 60 days) · extended until 2027-12-18');
    expect(itemLabel(item('k', 'ok'), 'status', '2026-10-19').description).toBe('package.json:1 · Supported');
    expect(itemLabel(item('u', 'unknown'), 'status', '2026-10-19').description).toBe('package.json:1 · Unrecognised');
  });
});

describe('ageString', () => {
  it('today, days, months, years', () => {
    expect(ageString('2026-10-19', '2026-10-19')).toBe('today');
    expect(ageString('2026-10-18', '2026-10-19')).toBe('1 days ago');
    expect(ageString('2026-08-20', '2026-10-19')).toBe('2 months ago');
    expect(ageString('2024-10-07', '2026-10-19')).toBe('2 years ago');
    expect(itemLabel(item('t', 'red', { date: '2026-10-19' }), 'status', '2026-10-19').description).toBe('package.json:1 · EOL 2026-10-19 (today)');
  });
});

describe('upgradeSuggestion', () => {
  it('exact clipboard string', () => {
    expect(upgradeSuggestion(redPython38)).toBe('Upgrade python 3.8 → 3.13 (supported until 2029-10-31)');
    expect(upgradeSuggestion(item('x', 'ok'))).toBeUndefined();
  });
});

describe('badge and footer', () => {
  it('badge is red + eoss + yellow', () => {
    expect(badgeFor({ red: 2, yellow: 3, eoss: 1 })).toEqual({ value: 6, tooltip: '2 end of life, 1 extended support only, 3 expiring soon' });
  });
  it('footer', () => {
    const fetchedAt = '2026-10-19T08:00:00.000Z';
    expect(footerText({ fetchedAt, stale: false }, new Date('2026-10-19T20:00:00.000Z')))
      .toBe(`Last refreshed ${new Date(fetchedAt).toLocaleString()} · cache expires in 36h`);
    expect(footerText({ stale: false }, new Date())).toBeUndefined();
  });
});

describe('EolTreeProvider groupBy persistence', () => {
  const memento = (init: Record<string, unknown> = {}) => {
    const data = { ...init }; const writes: [string, unknown][] = [];
    return { writes, get: <T>(k: string, d: T) => (k in data ? (data[k] as T) : d), update: async (k: string, v: unknown) => { writes.push([k, v]); data[k] = v; } };
  };
  it('reads eol.groupBy on construction, falling back to the setting', () => {
    expect(new EolTreeProvider(new InventoryStore(), memento({ 'eol.groupBy': 'file' }), 'status').groupBy).toBe('file');
    expect(new EolTreeProvider(new InventoryStore(), memento(), 'product').groupBy).toBe('product');
  });
  it('writes eol.groupBy on change', () => {
    const m = memento();
    const p = new EolTreeProvider(new InventoryStore(), m, 'status');
    const next: GroupBy = 'file';
    p.setGroupBy(next);
    expect(m.writes).toEqual([['eol.groupBy', 'file']]);
    expect(p.groupBy).toBe('file');
  });
});

describe('viewMessage', () => {
  const clean = '✓ Nothing past end of life.';
  it('clean with nodes and footer joins them', () => expect(viewMessage(true, true, 'Last refreshed X')).toBe(`${clean} · Last refreshed X`));
  it('clean with nodes and no footer is just the clean line', () => expect(viewMessage(true, true, undefined)).toBe(clean));
  it('clean with no nodes leaves the footer (welcome view renders)', () => expect(viewMessage(true, false, 'F')).toBe('F'));
  it('not clean leaves the footer', () => expect(viewMessage(false, true, 'F')).toBe('F'));
  it('not clean and no footer is undefined', () => expect(viewMessage(false, true, undefined)).toBeUndefined());
});
