/** Today's local calendar date as YYYY-MM-DD (same as core `todayIso`; copied so the extension does not bundle core). */
export function todayIso(clock: Date = new Date()): string {
  const y = String(clock.getFullYear()).padStart(4, '0');
  const m = String(clock.getMonth() + 1).padStart(2, '0');
  const d = String(clock.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
