import { describe, expect, it } from 'vitest';
import { formatTable } from '../src/format/table.js';
import type { InventoryItem, ScanResult } from '@eol-scan/core';
import { sampleResult } from './helpers.js';

const pos = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 2 } });
function mk(file: string, line: number, p: Partial<InventoryItem>): InventoryItem {
  return {
    id: `${file}:${line}`, detector: 'test', ecosystem: 'runtime', name: 'x', rawVersion: '1', source: 'versionfile', context: 'test',
    tier: 'orange', file, range: pos(line), anchorFile: file, anchorRange: pos(line), message: 'm', ...p,
  };
}
const n24 = (ctx: string) => `nodejs 24 active support ended on 2026-10-20; security fixes only until 2028-04-30 (${ctx}). Latest supported: 26 (until 2029-04-30).`;
const grouped: ScanResult = {
  items: [
    mk('release.yml', 9, { context: 'setup-node b', message: n24('setup-node b'), product: 'nodejs', cycle: '24', date: '2026-10-20' }),
    mk('nightly.yml', 2, { context: 'setup-node c', message: n24('setup-node c'), product: 'nodejs', cycle: '24', date: '2026-10-20' }),
    mk('release.yml', 3, { context: 'setup-node a', message: n24('setup-node a'), product: 'nodejs', cycle: '24', date: '2026-10-20' }),
    mk('ci.yml', 5, { context: 'setup-node d', message: n24('setup-node d'), product: 'nodejs', cycle: '24', date: '2026-10-20' }),
  ],
  errors: [],
};


describe('formatTable', () => {
  it('groups by tier in urgency order with summary line and no colour when not a TTY', () => {
    expect(formatTable(sampleResult, { color: false })).toMatchInlineSnapshot(`
      "End of life (1)
        .nvmrc:1  nodejs 16 reached end of life on 2023-09-11 (.nvmrc).

      Expiring soon (1)
        docker-compose.yml:3  postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker image).

      Active support ended (1)
        .python-version:1  python 3.13 active support ended on 2027-10-01; security fixes only until 2029-10-31 (.python-version).

      Unrecognised (1)
        tools.txt:1  frobnicate is not tracked by endoflife.date (tools.txt).

      Ignored without a reason (1)
        legacy/.nvmrc:1  nodejs 12

      1 end of life · 1 expiring soon · 1 active support ended · 1 ignored (1 without reason)
      "
    `);
  });
  it('omits Unrecognised when there are no unknown items', () => {
    const r = { ...sampleResult, items: sampleResult.items.filter((i) => i.tier !== 'unknown') };
    expect(formatTable(r, { color: false })).not.toContain('Unrecognised');
  });
  it('emits ANSI codes only when colour is on', () => {
    expect(formatTable(sampleResult, { color: true })).toContain('\u001b[');
    expect(formatTable(sampleResult, { color: false })).not.toContain('\u001b[');
  });
  it('groups repeated findings under one header with locations beneath', () => {
    const out = formatTable(grouped, { color: false });
    expect(out).toContain('nodejs 24 active support ended on 2026-10-20');
    expect(out).toContain('4 locations');
    expect(out.split('Latest supported: 26').length - 1).toBe(1);
    const locs = out.split('\n').filter((l) => /^ {4}\S+:\d+ {2}/.test(l)).map((l) => l.trim().split(' ')[0]);
    expect(locs).toEqual(['ci.yml:6', 'nightly.yml:3', 'release.yml:4', 'release.yml:10']);
  });
  it('renders a single-location group on one line', () => {
    expect(formatTable(sampleResult, { color: false })).toContain('\n  .nvmrc:1  nodejs 16 reached end of life on 2023-09-11 (.nvmrc).\n');
  });
  it('does not merge range and exact findings for the same cycle', () => {
    const r: ScanResult = { items: [
      mk('a.yml', 0, { context: 'x', message: 'nodejs 18 reached end of life on 2025-04-30 (x).', tier: 'red', date: '2025-04-30' }),
      mk('b.yml', 0, { context: 'y', message: 'nodejs 18 (range >=18) may reach end of life on 2025-04-30 (y).', tier: 'red', date: '2025-04-30' }),
    ], errors: [] };
    const out = formatTable(r, { color: false });
    expect(out).not.toContain('locations');
    expect(out).toContain('a.yml:1  ');
    expect(out).toContain('b.yml:1  ');
  });
  it('orders groups by earliest date, then location count, then name; undated last', () => {
    const t = (file: string, msg: string, date?: string) => mk(file, 0, { context: file, message: `${msg} (${file}).`, tier: 'red', ...(date ? { date } : {}) });
    const r: ScanResult = { items: [
      t('u.yml', 'zzz undated'),
      t('a1.yml', 'bbb one', '2024-01-01'),
      t('a2.yml', 'aaa two', '2024-01-01'), t('a3.yml', 'aaa two', '2024-01-01'),
      t('a4.yml', 'ccc one', '2024-01-01'),
      t('e.yml', 'early', '2020-01-01'),
    ], errors: [] };
    const heads = formatTable(r, { color: false }).split('\n').filter((l) => /^ {2}\S/.test(l) && !l.startsWith('  End')).map((l) => l.trim().split(/[ :]/)[0]);
    expect(heads).toEqual(['e.yml', 'aaa', 'a1.yml', 'a4.yml', 'u.yml']);
  });

  const HINT = 'Gate CI with --fail-on eoss · ignore inline with an eol-ignore comment';
  it('appends the --fail-on / eol-ignore hint only when hint is true and findings exist', () => {
    expect(formatTable(sampleResult, { color: false })).not.toContain(HINT);
    const withHint = formatTable(sampleResult, { color: false, hint: true });
    expect(withHint.trimEnd().split('\n').at(-1)).toBe(HINT);
  });
  it('omits the hint when there are no findings', () => {
    expect(formatTable({ items: [], errors: [] }, { color: false, hint: true })).not.toContain(HINT);
  });
});
