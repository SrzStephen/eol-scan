import { SERVER_COMMANDS, type AddIgnoreArgs, type DiagnosticData, type InventoryItem, type InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';
import { todayIso } from './today.js';
import type { Node } from './tree.js';

const FORMAT_ERROR = 'Use YYYY-MM-DD.';

/** Returns an error message, or undefined when `input` is a real calendar date after `today` (both YYYY-MM-DD). */
export function validateUntil(input: string, today: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!m) return FORMAT_ERROR;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return FORMAT_ERROR;
  return input > today ? undefined : 'Date must be in the future.';
}

/** Today plus 90 days, as YYYY-MM-DD. */
export function defaultUntil(today: string): string {
  const t = new Date(`${today}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 90);
  return t.toISOString().slice(0, 10);
}

export const DIAGNOSTIC_SOURCE = 'eol-scan';

export class IgnoreUntilProvider implements vscode.CodeActionProvider {
  static readonly metadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

  provideCodeActions(_doc: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext, _token?: vscode.CancellationToken): vscode.CodeAction[] {
    const out: vscode.CodeAction[] = [];
    for (const d of context.diagnostics) {
      if (d.source !== DIAGNOSTIC_SOURCE) continue;
      const data = (d as vscode.Diagnostic & { data?: DiagnosticData }).data;
      if (!data?.product) continue;
      const label = data.cycle !== undefined ? `${data.product} ${data.cycle}` : data.product;
      const title = `Ignore ${label} until…`;
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      action.command = { title, command: 'eol.ignoreUntil', arguments: [data] };
      out.push(action);
    }
    return out;
  }
}

const UPGRADEABLE_BASENAME = /^(\.(nvmrc|node-version|python-version|ruby-version|java-version)|Containerfile(\..*)?|Dockerfile(\..*)?|.*\.Dockerfile)$/;

/** True for single-version files and Dockerfiles whose anchor text is the version token itself. */
export function isUpgradeableFile(file: string): boolean {
  return UPGRADEABLE_BASENAME.test(file.split(/[\\/]/).pop() ?? '');
}

const baseName = (file: string): string => file.split(/[\\/]/).pop() ?? '';
const isContainerFile = (file: string): boolean => /^(Containerfile(\..*)?|Dockerfile(\..*)?|.*\.Dockerfile)$/.test(baseName(file));
const BARE_ONLY = /^\.(python|ruby|java)-version$/;

/**
 * Replacement text for the item's anchor range, or undefined unless the text is exactly the scanned version
 * token (or image ref) and `item.cycle` occurs once as a whole version token.
 */
export function buildUpgradeEdit(item: InventoryItem, rangeText: string): string | undefined {
  const cycle = item.cycle;
  const latest = item.latest?.cycle;
  if (!cycle || !latest || rangeText.includes('@sha256:')) return undefined;
  const file = item.anchorFile;
  if (BARE_ONLY.test(baseName(file))) {
    return rangeText === item.rawVersion && rangeText === cycle ? latest : undefined;
  }
  const container = isContainerFile(file);
  if (container ? !rangeText.endsWith(`:${item.rawVersion}`) : rangeText !== item.rawVersion) return undefined;
  const re = new RegExp(`(?<![\\w.])(v?)${cycle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.\\d+)*(?!\\w|\\.\\d)`, 'g');
  const matches = [...rangeText.matchAll(re)];
  if (matches.length !== 1) return undefined;
  const m = matches[0]!;
  // Image refs: only the tag's leading version; derived findings (e.g. a JDK inside maven:3.9-...-17) are refused.
  if (container && m.index !== rangeText.indexOf(':') + 1) return undefined;
  return rangeText.slice(0, m.index) + m[1] + latest + rangeText.slice(m.index + m[0].length);
}

const decoded = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

export class UpgradeProvider implements vscode.CodeActionProvider {
  static readonly metadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

  constructor(private readonly getPayload: () => InventoryPayload | undefined) {}

  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext, _token?: vscode.CancellationToken): vscode.CodeAction[] {
    const out: vscode.CodeAction[] = [];
    const payload = this.getPayload();
    if (!payload) return out;
    for (const d of context.diagnostics) {
      if (d.source !== DIAGNOSTIC_SOURCE) continue;
      const data = (d as vscode.Diagnostic & { data?: DiagnosticData }).data;
      if (!data?.itemId) continue;
      const folder = payload.folders.find((f) => f.uri === data.folderUri);
      const item = folder?.items.find((i) => i.id === data.itemId);
      if (!folder || !item?.latest || !isUpgradeableFile(item.anchorFile)) continue;
      const expected = `${folder.uri.replace(/\/+$/, '')}/${item.anchorFile.replace(/\\/g, '/')}`;
      if (decoded(doc.uri.toString()) !== decoded(expected)) continue;
      if (doc.isDirty) continue;
      const { start, end } = item.anchorRange;
      const range = new vscode.Range(start.line, start.character, end.line, end.character);
      const replacement = buildUpgradeEdit(item, doc.getText(range));
      if (replacement === undefined) continue;
      const title = `Upgrade ${item.product ?? item.name} to ${item.latest.cycle}`;
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      action.edit = new vscode.WorkspaceEdit();
      action.edit.replace(doc.uri, range, replacement);
      out.push(action);
    }
    return out;
  }
}

async function promptReason(): Promise<string | undefined> {
  return vscode.window.showInputBox({
    prompt: 'Reason for ignoring (required)',
    validateInput: (v) => (v.trim() ? undefined : 'A reason is required.'),
  });
}

async function send(client: { sendRequest(method: string, params: unknown): Promise<unknown> } | undefined, args: AddIgnoreArgs): Promise<void> {
  await client?.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.addIgnore, arguments: [args] });
}

type Sender = Parameters<typeof send>[0];

interface IgnoreTarget { folderUri: string; product?: string; cycle?: string; file?: string }

/** Maps a diagnostic payload or a tree node (the two ways the commands are invoked) to the item to ignore. */
export function ignoreTarget(input: DiagnosticData | Node | undefined): IgnoreTarget | undefined {
  if (!input) return undefined;
  if ("kind" in input) {
    return input.kind === "item"
      ? { folderUri: input.folderUri, product: input.item.product, cycle: input.item.cycle, file: input.item.anchorFile }
      : undefined;
  }
  return { folderUri: input.folderUri, product: input.product, cycle: input.cycle, file: input.file };
}

const rule = (t: IgnoreTarget & { product: string }): AddIgnoreArgs => ({ folderUri: t.folderUri, product: t.product, ...(t.cycle !== undefined ? { cycle: t.cycle } : {}) });

/** `eol.ignoreUntil`: prompts for a date and reason, then adds a dated ignore rule via the server. */
export async function ignoreUntil(getClient: () => Sender, input: DiagnosticData | Node | undefined): Promise<void> {
  const target = ignoreTarget(input);
  if (!target?.product) return;
  const today = todayIso();
  const until = await vscode.window.showInputBox({
    prompt: "Ignore until (YYYY-MM-DD)", value: defaultUntil(today), validateInput: (v) => validateUntil(v, today),
  });
  if (until === undefined) return;
  const reason = await promptReason();
  if (reason === undefined) return;
  await send(getClient(), { ...rule({ ...target, product: target.product }), until, reason: reason.trim() });
}

/** `eol.ignoreInFile` (tree context): ignores the product/cycle for the item's anchor file only. */
export async function ignoreInFile(getClient: () => Sender, input: DiagnosticData | Node | undefined): Promise<void> {
  const target = ignoreTarget(input);
  if (!target?.product || target.file === undefined) return;
  const reason = await promptReason();
  if (reason === undefined) return;
  await send(getClient(), { ...rule({ ...target, product: target.product }), file: target.file, reason: reason.trim() });
}
