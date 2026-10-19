import { describe, expect, it } from 'vitest';
import { statusText } from '../../src/statusbar.js';

const now = new Date('2026-10-19T12:00:00Z');

describe('statusText', () => {
  it.each([
    [{ red: 2, yellow: 2, orange: 1 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL 2🔴 2🟡 1🟠'],
    [{ red: 0, yellow: 0, orange: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL ✓'],
    [{ red: 1, yellow: 0, orange: 0 }, { stale: true, fetchedAt: '2026-10-14T08:00:00Z' }, '$(warning) EOL data 5d old'],
    [{ red: 0, yellow: 0, orange: 0 }, { stale: false, error: 'offline' }, '$(error) EOL data unavailable'],
  ])('statusText %o', (counts, catalog, text) => {
    expect(statusText(counts, catalog as never, now).text).toBe(text);
  });

  it('omits zero tiers and gives a non-empty tooltip', () => {
    const r = statusText({ red: 3, yellow: 0, orange: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, now);
    expect(r.text).toBe('$(shield) EOL 3🔴');
    expect(r.tooltip.length).toBeGreaterThan(0);
  });
});
