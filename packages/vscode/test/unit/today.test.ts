import { describe, expect, it } from 'vitest';
import { todayIso } from '../../src/today.js';

describe('todayIso', () => {
  it('uses local calendar fields, not the UTC date', () => {
    // Local evening of 19 Oct while UTC has already rolled over to 20 Oct.
    const clock = { getFullYear: () => 2026, getMonth: () => 9, getDate: () => 19, toISOString: () => '2026-10-20T01:00:00.000Z' } as unknown as Date;
    expect(todayIso(clock)).toBe('2026-10-19');
  });
  it('pads month and day', () => {
    expect(todayIso(new Date(2027, 0, 5, 23, 30))).toBe('2027-01-05');
  });
  it('defaults to the current local date', () => {
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(todayIso()).toBe(expected);
  });
});
