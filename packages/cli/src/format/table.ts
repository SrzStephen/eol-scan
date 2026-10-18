import pc from 'picocolors';
import type { InventoryItem, ScanResult } from '@eol-scan/core';

export const TIER_RANK: Record<'orange' | 'yellow' | 'red', number> = { orange: 1, yellow: 2, red: 3 };

export interface TableOptions { color: boolean; catalogWarning?: string }

const row = (i: InventoryItem, text: string = i.message): string => `  ${i.anchorFile}:${i.anchorRange.start.line + 1}  ${text}`;

export function formatTable(result: ScanResult, opts: TableOptions): string {
  const c = pc.createColors(opts.color);
  const live = result.items.filter((i) => !i.ignoredBy);
  const ignored = result.items.filter((i) => i.ignoredBy);
  const noReason = ignored.filter((i) => i.ignoredBy?.kind === 'config' && !i.ignoredBy.hasReason);

  const groups: { title: string; tier: InventoryItem['tier']; paint: (s: string) => string }[] = [
    { title: 'End of life', tier: 'red', paint: c.red },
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
    for (const i of items) lines.push(row(i));
    lines.push('');
  }
  if (noReason.length > 0) {
    lines.push(c.bold(`Ignored without a reason (${noReason.length})`));
    for (const i of noReason) lines.push(row(i, `${i.product ?? i.name} ${i.cycle ?? i.rawVersion}`));
    lines.push('');
  }
  lines.push(`${counts['red']} end of life · ${counts['yellow']} expiring soon · ${counts['orange']} active support ended · ${ignored.length} ignored (${noReason.length} without reason)`);
  if (opts.catalogWarning) lines.push(c.dim(`Note: ${opts.catalogWarning}`));
  return `${lines.join('\n')}\n`;
}
