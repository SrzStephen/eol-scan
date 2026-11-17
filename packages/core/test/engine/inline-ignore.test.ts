import { expect, it } from 'vitest';
import { hasInlineIgnore } from '../../src/engine/inline-ignore.js';

it.each([
  ['FROM python:3.8 # eol-ignore', 0, true], ['# eol-ignore\nFROM python:3.8', 1, true], ['// eol-ignore\n"node": ">=16"', 1, true],
  ['<!-- eol-ignore -->\n<TargetFramework>net6.0</TargetFramework>', 1, true], ['FROM python:3.8', 0, false], ['# eol-ignore\n\nFROM x', 2, false],
  ['  # eol-ignore\npython 3.6', 1, true], ['nodejs 14 # eol-ignore\npython 3.6', 1, false], ['nodejs 14 # eol-ignore\npython 3.6', 0, true],
  ['FROM node:14 // eol-ignore\nFROM python:3.6', 1, false],
])('hasInlineIgnore(%j, %i) = %s', (text, line, out) => expect(hasInlineIgnore(text, line)).toBe(out));

it('splits each anchor file into lines once, however many items it anchors', async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { vi } = await import('vitest');
  const { buildCatalog } = await import('../../src/catalog.js');
  const { DEFAULT_CONFIG } = await import('../../src/config/load.js');
  const { scan } = await import('../../src/engine/scan.js');
  const here = dirname(fileURLToPath(import.meta.url));
  const cat = buildCatalog(JSON.parse(readFileSync(resolve(here, '../fixtures/catalog.json'), 'utf8')));
  const root = mkdtempSync(join(tmpdir(), 'eol-inl-'));
  const text = 'a\nb\nc\n# unique-marker-xyz\n';
  writeFileSync(join(root, 'f.txt'), text);
  const range = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 1 } });
  const detector = {
    id: 'fake', globs: ['f.txt'], examples: [],
    detect: () => [0, 1, 2].map((l) => ({ detector: 'fake', ecosystem: 'runtime' as const, name: 'nodejs', product: 'nodejs', version: '14', rawVersion: '14', source: 'image' as const, file: 'f.txt', range: range(l), context: 'x' })),
  };
  const spy = vi.spyOn(String.prototype, 'split');
  try {
    const r = await scan({ root, config: DEFAULT_CONFIG, catalog: cat, today: '2026-10-19', detectors: [detector] });
    expect(r.items.length).toBeGreaterThanOrEqual(3);
    const lineSplits = spy.mock.contexts.filter((c) => c === text).length;
    expect(lineSplits).toBe(1);
  } finally { spy.mockRestore(); }
});
