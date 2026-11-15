// The custom LSP protocol between the extension and the WASM language server (crates/eol-lsp).
import type { Ecosystem, Range, Severity, Source, Tier } from './types.js';

export type { Range } from './types.js';

export interface InventoryItem {
  id: string;
  detector: string; ecosystem: Ecosystem; name: string; rawVersion: string; version?: string; source: Source; context: string;
  file: string; range: Range; anchorFile: string; anchorRange: Range;
  product?: string; productLabel?: string; cycle?: string; releaseDate?: string; latestPatch?: string;
  tier: Tier; kind?: 'eol' | 'eoas'; date?: string; daysUntil?: number;
  message: string; link?: string;
  latest?: { cycle: string; eolFrom: string | null };
  ignoredBy?: { kind: 'config'; index: number; line: number; hasReason: boolean } | { kind: 'inline' };
}
export interface ScanError { file: string; message: string }

export const INVENTORY_REQUEST = 'eol/inventory';
export const INVENTORY_CHANGED = 'eol/inventoryChanged';
export const SERVER_COMMANDS = { refresh: 'eol.server.refresh', rescan: 'eol.server.rescan', addIgnore: 'eol.server.addIgnore', openUrl: 'eol.server.openUrl' } as const;

export interface InventoryPayload {
  folders: { uri: string; name: string; configPath?: string; items: InventoryItem[]; errors: ScanError[] }[];
  catalog: { fetchedAt?: string; stale: boolean; error?: string; warning?: string };
}
export interface AddIgnoreArgs { folderUri: string; product?: string; cycle?: string; file?: string; until?: string; reason?: string }
export interface DisplaySettings { severity?: Partial<Record<'red' | 'yellow' | 'orange', Severity>>; offline?: boolean }
export interface DiagnosticData { itemId: string; folderUri: string; product?: string; cycle?: string; tier: Tier; link?: string; file: string }
