import { describe, expect, it } from 'vitest';
import { statusText } from '../../src/statusbar.js';

const now = new Date('2026-10-19T12:00:00Z');

describe('statusText', () => {
  it.each([
    [{ red: 2, yellow: 2, orange: 1, eoss: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL $(error) 2 $(warning) 2 $(info) 1'],
    [{ red: 0, yellow: 0, orange: 0, eoss: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, '$(shield) EOL ✓'],
    [{ red: 1, yellow: 0, orange: 0, eoss: 0 }, { stale: true, fetchedAt: '2026-10-14T08:00:00Z' }, '$(warning) EOL data 5d old'],
    [{ red: 0, yellow: 0, orange: 0, eoss: 0 }, { stale: false, error: 'offline' }, '$(error) EOL data unavailable'],
  ])('statusText %o', (counts, catalog, text) => {
    expect(statusText(counts, catalog as never, now).text).toBe(text);
  });

  it('omits zero tiers and gives a non-empty tooltip', () => {
    const r = statusText({ red: 3, yellow: 0, orange: 0, eoss: 0 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, now);
    expect(r.text).toBe('$(shield) EOL $(error) 3');
    expect(r.tooltip.length).toBeGreaterThan(0);
  });

  it.each([
    [{ red: 1, yellow: 1, orange: 1, eoss: 0 }, { stale: false }, 'error'],
    [{ red: 0, yellow: 2, orange: 1, eoss: 0 }, { stale: false }, 'warning'],
    [{ red: 0, yellow: 0, orange: 3, eoss: 0 }, { stale: false }, undefined],
    [{ red: 0, yellow: 0, orange: 0, eoss: 0 }, { stale: false }, undefined],
    [{ red: 2, yellow: 0, orange: 0, eoss: 0 }, { stale: true, fetchedAt: '2026-10-14T08:00:00Z' }, undefined],
    [{ red: 2, yellow: 0, orange: 0, eoss: 0 }, { stale: false, error: 'offline' }, undefined],
  ])('background %o %o', (counts, catalog, bg) => {
    expect(statusText(counts, catalog as never, now).background).toBe(bg);
  });

  it('shows eoss with its own icon after red', () => {
    const r = statusText({ red: 1, yellow: 1, orange: 0, eoss: 2 }, { stale: false, fetchedAt: '2026-10-19T08:00:00Z' }, now);
    expect(r.text).toBe('$(shield) EOL $(error) 1 $(credit-card) 2 $(warning) 1');
    expect(r.tooltip).toBe('1 end of life, 2 extended support only, 1 ending soon, 0 active support ended');
  });
  it('eoss alone gives a warning background', () =>
    expect(statusText({ red: 0, yellow: 0, orange: 0, eoss: 1 }, { stale: false } as never, now).background).toBe('warning'));
});
