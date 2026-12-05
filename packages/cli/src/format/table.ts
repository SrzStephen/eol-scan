import pc from 'picocolors';
import type { InventoryItem, ReportTier, ScanResult } from '@eol-scan/core';

export const TIER_RANK: Record<ReportTier, number> = { orange: 1, yellow: 2, eoss: 3, red: 4 };

export interface TableOptions { color: boolean; catalogWarning?: string; hint?: boolean }

const row = (i: InventoryItem, text: string = i.message): string => `  ${i.anchorFile}:${i.anchorRange.start.line + 1}  ${text}`;

export const headline = (i: InventoryItem): string => (i.context ? i.message.replace(` (${i.context})`, '') : i.message);

const loc = (i: InventoryItem): string => `${i.anchorFile}:${i.anchorRange.start.line + 1}`;

interface Group { key: string; items: InventoryItem[]; date: string | undefined }

function groupItems(items: InventoryItem[]): Group[] {
  const map = new Map<string, Group>();
  for (const i of items) {
    const key = headline(i);
    const g = map.get(key) ?? { key, items: [], date: undefined };
    g.items.push(i);
    if (i.date !== undefined && (g.date === undefined || i.date < g.date)) g.date = i.date;
    map.set(key, g);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.items.sort((a, b) => a.anchorFile.localeCompare(b.anchorFile) || a.anchorRange.start.line - b.anchorRange.start.line);
  }
  const cmpName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return groups.sort((a, b) => {
    if (a.date !== b.date) {
      if (a.date === undefined) return 1;
      if (b.date === undefined) return -1;
      return cmpName(a.date, b.date);
    }
    return b.items.length - a.items.length || cmpName(a.key, b.key);
  });
}

export function formatTable(result: ScanResult, opts: TableOptions): string {
  const c = pc.createColors(opts.color);
  const live = result.items.filter((i) => !i.ignoredBy);
  const ignored = result.items.filter((i) => i.ignoredBy);
  const noReason = ignored.filter((i) => i.ignoredBy?.kind === 'config' && !i.ignoredBy.hasReason);

  const groups: { title: string; tier: InventoryItem['tier']; paint: (s: string) => string }[] = [
    { title: 'End of life', tier: 'red', paint: c.red },
    { title: 'Extended support only', tier: 'eoss', paint: c.magenta },
    { title: 'Expiring soon', tier: 'yellow', paint: c.yellow },
    { title: 'Active support ended', tier: 'orange', paint: (s) => c.yellow(c.dim(s)) },
    { title: 'Unrecognised', tier: 'unknown', paint: c.dim },
  ];

  const lines: string[] = [];
  const counts: Record<string, number> = {};
  for (const g of groups) {
    const items = live.filter((i) => i.tier === g.tier);
    counts[g.tier] = items.length;
    if (items.length === 0) continue;
    lines.push(c.bold(g.paint(`${g.title} (${items.length})`)));
    if (g.tier === 'unknown') {
      for (const i of items) lines.push(row(i));
    } else {
      for (const grp of groupItems(items)) {
        const first = grp.items[0]!;
        if (grp.items.length === 1) { lines.push(row(first)); continue; }
        lines.push(`  ${c.bold(grp.key)}   ${c.dim(`${grp.items.length} locations`)}`);
        for (const i of grp.items) lines.push(`    ${loc(i)}  ${i.context}`);
      }
    }
    lines.push('');
  }
  if (noReason.length > 0) {
    lines.push(c.bold(`Ignored without a reason (${noReason.length})`));
    for (const i of noReason) lines.push(row(i, `${i.product ?? i.name} ${i.cycle ?? i.rawVersion}`));
    lines.push('');
  }
  lines.push(`${counts['red']} end of life · ${counts['eoss'] ? `${counts['eoss']} extended support only · ` : ''}${counts['yellow']} expiring soon · ${counts['orange']} active support ended · ${ignored.length} ignored (${noReason.length} without reason)`);
  if (opts.hint && live.length > 0) lines.push(c.dim('Gate CI with --fail-on eoss · ignore inline with an eol-ignore comment'));
  if (opts.catalogWarning) lines.push(c.dim(`Note: ${opts.catalogWarning}`));
  return `${lines.join('\n')}\n`;
}
