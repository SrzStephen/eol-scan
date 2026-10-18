import type { InventoryItem, ScanError } from './engine/scan.js';
import type { Severity, Tier } from './types.js';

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
