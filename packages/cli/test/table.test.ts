import { describe, expect, it } from 'vitest';
import { formatTable } from '../src/format/table.js';
import { sampleResult } from './helpers.js';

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
});
