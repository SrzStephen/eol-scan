import type { InventoryItem, Range } from '@eol-scan/core';
import * as vscode from 'vscode';
import type { InventoryStore } from './inventory-store.js';
import { todayIso } from './today.js';
import { ageString } from './tree.js';

type DecoTier = 'red' | 'eoss' | 'yellow' | 'orange';
export interface DecorationSpec { range: Range; after?: string }

function daysUntil(item: InventoryItem, today: string): number | undefined {
  if (item.daysUntil !== undefined) return item.daysUntil;
  if (!item.date) return undefined;
  return Math.round((Date.parse(`${item.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

function afterText(item: InventoryItem, today: string): string {
  switch (item.tier) {
    case 'red':
      return item.date ? `● EOL ${ageString(item.date, today)}` : '● EOL';
    case 'eoss': {
      // Pre-warning: standard support has not ended yet.
      if (item.daysUntil !== undefined || (item.date !== undefined && item.date > today)) {
        const d = daysUntil(item, today)!;
        return `● Standard support ends in ${d} ${d === 1 ? 'day' : 'days'}`;
      }
      return item.until ? `● Extended support only until ${item.until}` : '● Extended support only';
    }
    case 'yellow': {
      const d = daysUntil(item, today);
      if (item.kind === 'eoes') return d === undefined ? '● Extended support ends soon' : `● Extended support ends in ${d} days`;
      return d === undefined ? '● EOL soon' : `● EOL in ${d} days`;
    }
    default:
      return item.date ? `● Active support ended ${ageString(item.date, today)}` : '● Active support ended';
  }
}

/** Pure: one entry per non-ignored red/eoss/yellow/orange item, on its anchor range. */
export function decorationSpecs(items: InventoryItem[], today: string, opts: { inlineText: boolean }): Record<DecoTier, DecorationSpec[]> {
  const out: Record<DecoTier, DecorationSpec[]> = { red: [], eoss: [], yellow: [], orange: [] };
  for (const item of items) {
    if (item.ignoredBy) continue;
    if (item.tier !== 'red' && item.tier !== 'eoss' && item.tier !== 'yellow' && item.tier !== 'orange') continue;
    out[item.tier].push(opts.inlineText ? { range: item.anchorRange, after: afterText(item, today) } : { range: item.anchorRange });
  }
  return out;
}

const TIERS: DecoTier[] = ['red', 'eoss', 'yellow', 'orange'];

export class EolDecorations implements vscode.Disposable {
  private types: Record<DecoTier, vscode.TextEditorDecorationType> | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly store: InventoryStore, private readonly extensionUri: vscode.Uri) {
    this.rebuild();
    this.subs.push(
      store.onDidChange(() => this.applyAll()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.applyAll()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('eol.decorations')) {
          this.rebuild();
          this.applyAll();
        }
      }),
    );
    this.applyAll();
  }

  private rebuild(): void {
    if (this.types) for (const t of TIERS) this.types[t].dispose();
    const cfg = vscode.workspace.getConfiguration('eol.decorations');
    const gutter = cfg.get<boolean>('gutter', true);
    const ruler = cfg.get<boolean>('overviewRuler', true);
    const make = (tier: DecoTier): vscode.TextEditorDecorationType => {
      const color = new vscode.ThemeColor(`eol.${tier}Color`);
      return vscode.window.createTextEditorDecorationType({
        isWholeLine: false,
        ...(gutter ? { gutterIconPath: vscode.Uri.joinPath(this.extensionUri, 'media', `dot-${tier}.svg`), gutterIconSize: 'contain' } : {}),
        ...(ruler ? { overviewRulerColor: color, overviewRulerLane: vscode.OverviewRulerLane.Right } : {}),
        after: { color, margin: '0 0 0 2em', fontStyle: 'italic' },
      });
    };
    this.types = { red: make('red'), eoss: make('eoss'), yellow: make('yellow'), orange: make('orange') };
  }

  private applyAll(): void {
    for (const editor of vscode.window.visibleTextEditors) this.apply(editor);
  }

  private apply(editor: vscode.TextEditor): void {
    const types = this.types;
    if (!types) return;
    const inlineText = vscode.workspace.getConfiguration('eol.decorations').get<boolean>('inlineText', true);
    const today = todayIso();
    const specs = decorationSpecs(this.store.itemsForFile(editor.document.uri.toString()), today, { inlineText });
    for (const tier of TIERS) {
      editor.setDecorations(types[tier], specs[tier].map((s) => ({
        range: new vscode.Range(s.range.start.line, s.range.start.character, s.range.end.line, s.range.end.character),
        ...(s.after ? { renderOptions: { after: { contentText: s.after } } } : {}),
      })));
    }
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    if (this.types) for (const t of TIERS) this.types[t].dispose();
    this.types = undefined;
  }
}
