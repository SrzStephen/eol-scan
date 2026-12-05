import type { InventoryItem, InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';

/** Single source of truth for the tree, decorations and status bar. */
export class InventoryStore {
  private readonly emitter = new vscode.EventEmitter<InventoryPayload>();
  readonly onDidChange: vscode.Event<InventoryPayload> = this.emitter.event;
  current: InventoryPayload | undefined;

  set(p: InventoryPayload): void {
    this.current = p;
    this.emitter.fire(p);
  }

  /** Items whose anchor file is the given document, resolved against each folder's URI. */
  itemsForFile(uri: string): InventoryItem[] {
    const target = normalise(uri);
    const out: InventoryItem[] = [];
    for (const folder of this.current?.folders ?? []) {
      const base = folder.uri.replace(/\/+$/, '');
      for (const item of folder.items) {
        if (normalise(`${base}/${item.anchorFile}`) === target) out.push(item);
      }
    }
    return out;
  }

  /** Active findings only: ignored items and unknown/ok tiers are not counted. */
  counts(): { red: number; yellow: number; orange: number; eoss: number } {
    const c = { red: 0, yellow: 0, orange: 0, eoss: 0 };
    for (const folder of this.current?.folders ?? []) {
      for (const item of folder.items) {
        if (item.ignoredBy) continue;
        if (item.tier === 'red' || item.tier === 'eoss' || item.tier === 'yellow' || item.tier === 'orange') c[item.tier]++;
      }
    }
    return c;
  }

  dispose(): void { this.emitter.dispose(); }
}

function normalise(uri: string): string {
  try { return decodeURIComponent(uri); } catch { return uri; }
}
