import type { ScanResult } from '@eol-scan/core';

export function formatJson(result: ScanResult, meta: { fetchedAt: string; stale: boolean }): string {
  return `${JSON.stringify({
    version: 1,
    catalog: { fetchedAt: meta.fetchedAt, stale: meta.stale },
    items: result.items,
    errors: result.errors,
  }, null, 2)}\n`;
}
