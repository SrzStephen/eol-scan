import { expect, it } from 'vitest';
import { daysBetween, todayIso } from '../src/dates.js';

it('todayIso uses local date', () => {
  const d = new Date(2026, 9, 18, 17, 0, 0); // local 2026-10-18 17:00
  expect(todayIso(d)).toBe('2026-10-18');
});
it('daysBetween counts calendar days', () => {
  expect(daysBetween('2026-10-19', '2026-11-12')).toBe(24);
  expect(daysBetween('2026-10-19', '2026-10-19')).toBe(0);
  expect(daysBetween('2026-10-19', '2026-10-01')).toBe(-18);
});
