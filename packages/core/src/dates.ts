/** The only clock reader in core. Uses local calendar fields. */
export function todayIso(clock: Date = new Date()): string {
  const y = String(clock.getFullYear()).padStart(4, '0');
  const m = String(clock.getMonth() + 1).padStart(2, '0');
  const d = String(clock.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const MS_PER_DAY = 86_400_000;

/** UTC calendar-day difference, `to - from`. Inputs are YYYY-MM-DD. */
export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / MS_PER_DAY);
}
