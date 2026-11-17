import type { InventoryItem, InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';
import type { InventoryStore } from './inventory-store.js';
import { todayIso } from './today.js';

export type GroupBy = 'status' | 'file' | 'product';
type Tier = InventoryItem['tier'];
export type Node =
  | { kind: 'folder'; uri: string; name: string }
  | { kind: 'group'; key: string; label: string; tier?: Tier; count: number; collapsed?: boolean }
  | { kind: 'item'; item: InventoryItem; folderUri: string };
export interface TreeModel { roots: Node[]; children(n: Node): Node[] }
type GroupNode = Extract<Node, { kind: 'group' }>;

const TIER_GROUPS: { tier: Tier; label: string; collapsed?: boolean }[] = [
  { tier: 'red', label: 'End of life' },
  { tier: 'eoss', label: 'Extended support only' },
  { tier: 'yellow', label: 'Expiring soon' },
  { tier: 'orange', label: 'Active support ended' },
  { tier: 'ok', label: 'Supported', collapsed: true },
  { tier: 'unknown', label: 'Unrecognised', collapsed: true },
];

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const line = (i: InventoryItem): number => i.anchorRange.start.line;

function groupsFor(items: InventoryItem[], groupBy: GroupBy, folderUri: string, kids: Map<Node, Node[]>): Node[] {
  const make = (g: Omit<GroupNode, 'kind' | 'count'>, list: InventoryItem[]): Node => {
    const node: Node = { kind: 'group', ...g, count: list.length };
    kids.set(node, list.map((item): Node => ({ kind: 'item', item, folderUri })));
    return node;
  };
  const out: Node[] = [];
  if (groupBy === 'status') {
    const active = items.filter((i) => !i.ignoredBy);
    for (const g of TIER_GROUPS) {
      const list = active.filter((i) => i.tier === g.tier);
      if (list.length > 0) out.push(make({ key: g.tier, label: g.label, tier: g.tier, ...(g.collapsed ? { collapsed: true } : {}) }, list));
    }
    const ignored = items.filter((i) => i.ignoredBy);
    if (ignored.length > 0) out.push(make({ key: 'ignored', label: 'Ignored', collapsed: true }, ignored));
    return out;
  }
  const keyOf = groupBy === 'file' ? (i: InventoryItem) => i.anchorFile : (i: InventoryItem) => i.product ?? i.name;
  const buckets = new Map<string, InventoryItem[]>();
  for (const i of items) {
    const k = keyOf(i);
    const b = buckets.get(k);
    if (b) b.push(i); else buckets.set(k, [i]);
  }
  for (const k of [...buckets.keys()].sort(cmp)) {
    const list = buckets.get(k)!.slice().sort((a, b) => (groupBy === 'file' ? 0 : cmp(a.anchorFile, b.anchorFile)) || line(a) - line(b));
    out.push(make({ key: k, label: k }, list));
  }
  return out;
}

/** Pure: builds the node hierarchy for a payload. Single-root workspaces skip the folder level. */
export function buildTree(payload: InventoryPayload, groupBy: GroupBy): TreeModel {
  const kids = new Map<Node, Node[]>();
  const multi = payload.folders.length > 1;
  const roots: Node[] = [];
  for (const f of payload.folders) {
    const groups = groupsFor(f.items, groupBy, f.uri, kids);
    if (multi) {
      const folder: Node = { kind: 'folder', uri: f.uri, name: f.name };
      kids.set(folder, groups);
      roots.push(folder);
    } else {
      roots.push(...groups);
    }
  }
  return { roots, children: (n) => kids.get(n) ?? [] };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** "today", "N days ago" (<60), "N months ago" (<730 days), else "N years ago". */
export function ageString(date: string, now: string): string {
  const days = daysBetween(date, now);
  if (days <= 0) return 'today';
  if (days < 60) return `${days} days ago`;
  if (days < 730) return `${Math.round(days / 30.44)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

function milestone(item: InventoryItem, now: string): string {
  switch (item.tier) {
    case 'red':
      return item.date ? `EOL ${item.date} (${ageString(item.date, now)})` : 'EOL';
    case 'eoss': {
      const std = item.daysUntil !== undefined
        ? `Standard support ends ${item.date} (in ${item.daysUntil} days)`
        : item.date ? `Standard support ended ${item.date}` : 'Standard support ended';
      return item.until ? `${std} · extended until ${item.until}` : std;
    }
    case 'yellow':
      return item.date ? `${item.kind === 'eoes' ? 'Extended support ends' : 'EOL'} ${item.date}${item.daysUntil !== undefined ? ` (in ${item.daysUntil} days)` : ''}` : 'EOL soon';
    case 'orange':
      return item.date ? `Active support ended ${item.date}` : 'Active support ended';
    case 'ok':
      return item.date ? `Supported until ${item.date}` : 'Supported';
    default:
      return 'Unrecognised';
  }
}

export function itemLabel(item: InventoryItem, groupBy: GroupBy, now: string): { label: string; description: string; tooltip: string } {
  const where = `${item.anchorFile}:${line(item) + 1}`;
  const parts = [groupBy === 'file' ? `line ${line(item) + 1}` : where, milestone(item, now)];
  if (item.ignoredBy && groupBy !== 'status') parts.push('ignored');
  const tip: string[] = [];
  if (item.releaseDate) tip.push(`Released ${item.releaseDate}`);
  if (item.latestPatch) tip.push(`Latest patch: ${item.latestPatch}`);
  if (item.latest) tip.push(`Latest supported: ${item.latest.cycle}${item.latest.eolFrom ? ` (supported until ${item.latest.eolFrom})` : ''}`);
  if (item.link) tip.push(`[endoflife.date](${item.link})`);
  return {
    label: `${item.name} ${item.rawVersion}`,
    description: parts.join(' · '),
    tooltip: [item.message, ...tip].join('\n\n'),
  };
}

/** Clipboard text for "Copy upgrade suggestion"; undefined when there is no upgrade target. */
export function upgradeSuggestion(item: InventoryItem): string | undefined {
  if (!item.latest) return undefined;
  const from = `${item.product ?? item.name} ${item.cycle ?? item.rawVersion}`;
  return `Upgrade ${from} → ${item.latest.cycle}${item.latest.eolFrom ? ` (supported until ${item.latest.eolFrom})` : ''}`;
}

export function badgeFor(c: { red: number; yellow: number; eoss: number }): { value: number; tooltip: string } {
  return { value: c.red + c.eoss + c.yellow, tooltip: `${c.red} end of life, ${c.eoss} extended support only, ${c.yellow} expiring soon` };
}

const DEFAULT_CACHE_TTL_HOURS = 48;
export function footerText(catalog: InventoryPayload['catalog'], now: Date, ttlHours = DEFAULT_CACHE_TTL_HOURS): string | undefined {
  if (!catalog.fetchedAt) return undefined;
  const fetched = Date.parse(catalog.fetchedAt);
  if (Number.isNaN(fetched)) return undefined;
  const hours = Math.max(0, Math.round(ttlHours - (now.getTime() - fetched) / 3_600_000));
  return `Last refreshed ${new Date(fetched).toLocaleString()} · cache expires in ${hours}h`;
}

const CLEAN_MESSAGE = '✓ Nothing past end of life.';

/**
 * Tree view message. VS Code renders the `eol.clean` welcome view only when the tree has no roots, so when clean
 * but the tree still has (collapsed) groups, surface the clean state in the message instead.
 */
export function viewMessage(clean: boolean, hasNodes: boolean, footer: string | undefined): string | undefined {
  if (!clean || !hasNodes) return footer;
  return footer ? `${CLEAN_MESSAGE} · ${footer}` : CLEAN_MESSAGE;
}

/** The slice of vscode.Memento the provider needs. */
export interface StateStore {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}
const GROUP_BY_KEY = 'eol.groupBy';
const ICON_COLOR: Partial<Record<Tier, string>> = { red: 'eol.redColor', eoss: 'eol.eossColor', yellow: 'eol.yellowColor', orange: 'eol.orangeColor' };

export class EolTreeProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private model: TreeModel = { roots: [], children: () => [] };
  private mode: GroupBy;
  private readonly sub: { dispose(): void };

  constructor(private readonly store: InventoryStore, private readonly state: StateStore, fallback: GroupBy) {
    this.mode = state.get<GroupBy>(GROUP_BY_KEY, fallback);
    this.rebuild();
    this.sub = store.onDidChange(() => { this.rebuild(); this.emitter.fire(undefined); });
  }

  get groupBy(): GroupBy { return this.mode; }

  setGroupBy(g: GroupBy): void {
    this.mode = g;
    void this.state.update(GROUP_BY_KEY, g);
    this.rebuild();
    this.emitter.fire(undefined);
  }

  private rebuild(): void {
    this.model = this.store.current ? buildTree(this.store.current, this.mode) : { roots: [], children: () => [] };
  }

  getChildren(node?: Node): Node[] { return node ? this.model.children(node) : this.model.roots; }

  getTreeItem(node: Node): vscode.TreeItem {
    const S = vscode.TreeItemCollapsibleState;
    if (node.kind === 'folder') {
      const t = new vscode.TreeItem(node.name, S.Expanded);
      t.iconPath = new vscode.ThemeIcon('folder');
      return t;
    }
    if (node.kind === 'group') {
      const t = new vscode.TreeItem(node.label, node.collapsed ? S.Collapsed : S.Expanded);
      t.description = String(node.count);
      const color = node.tier ? ICON_COLOR[node.tier] : undefined;
      if (node.tier === 'ok') t.iconPath = new vscode.ThemeIcon('pass');
      else if (node.tier === 'unknown') t.iconPath = new vscode.ThemeIcon('question');
      else if (color) t.iconPath = new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(color));
      return t;
    }
    const { item } = node;
    const now = todayIso();
    const l = itemLabel(item, this.mode, now);
    const t = new vscode.TreeItem(l.label, S.None);
    t.description = l.description;
    t.tooltip = new vscode.MarkdownString(l.tooltip);
    const color = ICON_COLOR[item.tier];
    t.iconPath = color ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(color))
      : new vscode.ThemeIcon(item.tier === 'ok' ? 'pass' : 'question');
    t.contextValue = `eolItem.${item.tier}`;
    const r = item.anchorRange;
    t.command = {
      command: 'vscode.open', title: 'Open',
      arguments: [vscode.Uri.parse(`${node.folderUri.replace(/\/+$/, '')}/${item.anchorFile}`), {
        selection: new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character),
      }],
    };
    return t;
  }

  dispose(): void { this.sub.dispose(); this.emitter.dispose(); }
}
