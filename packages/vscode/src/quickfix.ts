import { SERVER_COMMANDS, type AddIgnoreArgs, type DiagnosticData } from '@eol-scan/core';
import * as vscode from 'vscode';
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

export function todayString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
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
  const today = todayString();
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
