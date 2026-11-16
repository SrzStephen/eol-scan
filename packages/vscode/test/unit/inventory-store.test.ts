import type { InventoryItem, InventoryPayload } from '@eol-scan/core';
import { describe, expect, it } from 'vitest';
import { InventoryStore } from '../../src/inventory-store.js';

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
function item(id: string, tier: InventoryItem['tier'], over: Partial<InventoryItem> = {}): InventoryItem {
  return {
    id, detector: 'd', ecosystem: 'node', name: 'n', rawVersion: '1', source: 'file', context: '', file: 'package.json', range,
    anchorFile: 'package.json', anchorRange: range, tier, message: 'm', ...over,
  } as InventoryItem;
}
const catalog = { stale: false };

describe('InventoryStore', () => {
  it('counts exclude ignored and unknown', () => {
    const store = new InventoryStore();
    expect(store.counts()).toEqual({ red: 0, yellow: 0, orange: 0, eoss: 0 });
    store.set({
      folders: [
        { uri: 'file:///a', name: 'a', errors: [], items: [item('r1', 'red'), item('y1', 'yellow'), item('y2', 'yellow'), item('ok', 'ok'), item('u', 'unknown'), item('ri', 'red', { ignoredBy: { kind: 'inline' } })] },
        { uri: 'file:///b', name: 'b', errors: [], items: [item('o1', 'orange'), item('r2', 'red'), item('e1', 'eoss'), item('oi', 'orange', { ignoredBy: { kind: 'config', index: 0, line: 1, hasReason: false } })] },
      ],
      catalog,
    });
    expect(store.counts()).toEqual({ red: 2, yellow: 2, orange: 1, eoss: 1 });
  });

  it('itemsForFile matches anchorFile under folder uri', () => {
    const store = new InventoryStore();
    store.set({
      folders: [
        { uri: 'file:///work/a', name: 'a', errors: [], items: [item('a-pkg', 'red'), item('a-sub', 'red', { anchorFile: 'sub/package.json' }), item('a-dock', 'red', { anchorFile: 'Dockerfile' })] },
        { uri: 'file:///work/b/', name: 'b', errors: [], items: [item('b-pkg', 'yellow')] },
      ],
      catalog,
    });
    expect(store.itemsForFile('file:///work/a/package.json').map((i) => i.id)).toEqual(['a-pkg']);
    expect(store.itemsForFile('file:///work/a/sub/package.json').map((i) => i.id)).toEqual(['a-sub']);
    expect(store.itemsForFile('file:///work/b/package.json').map((i) => i.id)).toEqual(['b-pkg']);
    expect(store.itemsForFile('file:///work/c/package.json')).toEqual([]);
  });

  it('fires onDidChange and exposes current', () => {
    const store = new InventoryStore();
    const seen: InventoryPayload[] = [];
    store.onDidChange((p) => seen.push(p));
    const p: InventoryPayload = { folders: [], catalog };
    store.set(p);
    expect(seen).toEqual([p]);
    expect(store.current).toBe(p);
  });
});
