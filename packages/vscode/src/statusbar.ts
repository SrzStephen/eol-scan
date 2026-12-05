import type { InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';
import type { InventoryStore } from './inventory-store.js';

type Counts = { red: number; yellow: number; orange: number; eoss: number };

export function statusText(counts: Counts, catalog: InventoryPayload['catalog'], now: Date): { text: string; tooltip: string; background?: 'error' | 'warning' } {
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
    counts.red > 0 ? `$(error) ${counts.red}` : '',
    counts.eoss > 0 ? `$(credit-card) ${counts.eoss}` : '',
    counts.yellow > 0 ? `$(warning) ${counts.yellow}` : '',
    counts.orange > 0 ? `$(info) ${counts.orange}` : '',
  ].filter(Boolean);
  const background = counts.red > 0 ? 'error' : counts.eoss > 0 || counts.yellow > 0 ? 'warning' : undefined;
  return { text: `$(shield) EOL ${parts.length > 0 ? parts.join(' ') : '✓'}`, tooltip: summary(counts), background };
}

export function countSummary(c: Counts): string {
  return `${c.red} end of life, ${c.eoss} extended support only, ${c.yellow} ending soon, ${c.orange} active support ended`;
}

function summary(c: Counts): string {
  return countSummary(c);
}

export function createStatusBar(store: InventoryStore): vscode.Disposable {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.command = 'workbench.view.extension.eol';
  const update = (): void => {
    if (!store.current) { item.hide(); return; }
    const { text, tooltip, background } = statusText(store.counts(), store.current.catalog, new Date());
    item.text = text;
    const md = new vscode.MarkdownString(`${tooltip}\n\n[Rescan](command:eol.rescan)`);
    md.isTrusted = { enabledCommands: ['eol.rescan'] };
    item.tooltip = md;
    item.backgroundColor = background ? new vscode.ThemeColor(`statusBarItem.${background}Background`) : undefined;
    item.show();
  };
  const sub = store.onDidChange(update);
  update();
  return vscode.Disposable.from(item, sub);
}
