import type { InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';
import type { InventoryStore } from './inventory-store.js';

type Counts = { red: number; yellow: number; orange: number };

export function statusText(counts: Counts, catalog: InventoryPayload['catalog'], now: Date): { text: string; tooltip: string } {
  if (catalog.error) {
    return { text: '$(error) EOL data unavailable', tooltip: `End-of-life data could not be loaded: ${catalog.error}` };
  }
  if (catalog.stale) {
    const fetched = catalog.fetchedAt ? Date.parse(catalog.fetchedAt) : NaN;
    const days = Number.isNaN(fetched) ? undefined : Math.max(0, Math.floor((now.getTime() - fetched) / 86_400_000));
    return {
      text: days === undefined ? '$(warning) EOL data stale' : `$(warning) EOL data ${days}d old`,
      tooltip: `End-of-life data is stale${catalog.fetchedAt ? ` (fetched ${catalog.fetchedAt})` : ''}. ${summary(counts)}`,
    };
  }
  const parts = [
    counts.red > 0 ? `${counts.red}🔴` : '',
    counts.yellow > 0 ? `${counts.yellow}🟡` : '',
    counts.orange > 0 ? `${counts.orange}🟠` : '',
  ].filter(Boolean);
  return { text: `$(shield) EOL ${parts.length > 0 ? parts.join(' ') : '✓'}`, tooltip: summary(counts) };
}

function summary(c: Counts): string {
  return `${c.red} end of life, ${c.yellow} ending soon, ${c.orange} newer cycle available`;
}

export function createStatusBar(store: InventoryStore): vscode.Disposable {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.command = 'workbench.view.extension.eol';
  const update = (): void => {
    if (!store.current) { item.hide(); return; }
    const { text, tooltip } = statusText(store.counts(), store.current.catalog, new Date());
    item.text = text;
    item.tooltip = tooltip;
    item.show();
  };
  const sub = store.onDidChange(update);
  update();
  return vscode.Disposable.from(item, sub);
}
