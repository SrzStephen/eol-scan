import { SERVER_COMMANDS, type DiagnosticData } from '@eol-scan/core';
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { createClient, startClient } from './client.js';
import { EolDecorations } from './decorations.js';
import { InventoryStore } from './inventory-store.js';
import { IgnoreUntilProvider, UpgradeProvider, ignoreInFile, ignoreUntil } from './quickfix.js';
import { createStatusBar } from './statusbar.js';
import { EolTreeProvider, badgeFor, footerText, upgradeSuggestion, viewMessage, type GroupBy, type Node } from './tree.js';

let client: LanguageClient | undefined;

async function runServerCommand(command: string): Promise<void> {
  await client?.sendRequest('workspace/executeCommand', { command });
}

async function openConfig(store: InventoryStore, node?: Node): Promise<void> {
  const folders = store.current?.folders ?? [];
  const uri = node?.kind === 'folder' ? node.uri : node?.kind === 'item' ? node.folderUri : undefined;
  const folder = folders.find((f) => f.uri === uri) ?? folders[0];
  const target = folder?.configPath
    ? vscode.Uri.file(folder.configPath)
    : folder ? vscode.Uri.joinPath(vscode.Uri.parse(folder.uri), '.eolrc.toml')
    : vscode.workspace.workspaceFolders?.[0] && vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, '.eolrc.toml');
  if (!target) return;
  try {
    await vscode.workspace.fs.stat(target);
  } catch {
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('# eol-scan configuration\n'));
  }
  await vscode.window.showTextDocument(target);
}

export async function activate(context: vscode.ExtensionContext): Promise<{ store: InventoryStore }> {
  const store = new InventoryStore();
  const configured = vscode.workspace.getConfiguration('eol').get<GroupBy>('tree.groupBy', 'status');
  const provider = new EolTreeProvider(store, context.workspaceState, configured);
  const view = vscode.window.createTreeView<Node>('eol.tree', { treeDataProvider: provider });
  const updateView = (): void => {
    const cur = store.current;
    view.badge = cur ? badgeFor(store.counts()) : undefined;
    const c = store.counts();
    const catalogError = !!cur?.catalog.error;
    const clean = !!cur && !catalogError && c.red + c.yellow + c.orange === 0;
    view.message = cur ? viewMessage(clean, provider.getChildren().length > 0, footerText(cur.catalog, new Date())) : undefined;
    void vscode.commands.executeCommand('setContext', 'eol.clean', clean);
    void vscode.commands.executeCommand('setContext', 'eol.catalogError', catalogError);
  };
  context.subscriptions.push(
    store, createStatusBar(store), new EolDecorations(store, context.extensionUri), provider, view, store.onDidChange(updateView),
    vscode.commands.registerCommand('eol.rescan', () => runServerCommand(SERVER_COMMANDS.rescan)),
    vscode.commands.registerCommand('eol.refreshCache', () => runServerCommand(SERVER_COMMANDS.refresh)),
    vscode.commands.registerCommand('eol.groupBy', async () => {
      const pick = await vscode.window.showQuickPick(
        [{ label: 'Status', id: 'status' }, { label: 'File', id: 'file' }, { label: 'Product', id: 'product' }]
          .map((p) => ({ ...p, description: p.id === provider.groupBy ? 'current' : '' })),
        { placeHolder: 'Group by' });
      if (pick) provider.setGroupBy(pick.id as GroupBy);
    }),
    vscode.commands.registerCommand('eol.openConfig', (node?: Node) => openConfig(store, node)),
    vscode.commands.registerCommand('eol.copyUpgrade', async (node?: Node) => {
      const text = node?.kind === 'item' ? upgradeSuggestion(node.item) : undefined;
      if (text) await vscode.env.clipboard.writeText(text);
      else void vscode.window.showInformationMessage('No upgrade suggestion available for this item.');
    }),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new IgnoreUntilProvider(), IgnoreUntilProvider.metadata),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new UpgradeProvider(() => store.current), UpgradeProvider.metadata),
    vscode.commands.registerCommand('eol.ignoreUntil', (arg?: DiagnosticData | Node) => ignoreUntil(() => client, arg)),
    vscode.commands.registerCommand('eol.ignoreInFile', (arg?: DiagnosticData | Node) => ignoreInFile(() => client, arg)),
    vscode.commands.registerCommand('eol.showProblems', () => vscode.commands.executeCommand('workbench.actions.view.problems')),
    vscode.commands.registerCommand('eol.showSummary', async () => {
      const c = store.counts();
      const pick = await vscode.window.showInformationMessage(
        `${c.red} end of life, ${c.yellow} ending soon, ${c.orange} newer cycle available`, 'Open tree');
      if (pick === 'Open tree') await vscode.commands.executeCommand('workbench.view.extension.eol');
    }),
    vscode.commands.registerCommand('eol.openOnSite', async (node?: Node) => {
      if (node?.kind === 'item' && node.item.link) await vscode.env.openExternal(vscode.Uri.parse(node.item.link));
    }),
  );
  client = createClient(context, store);
  await startClient(client, store);
  return { store };
}

export async function deactivate(): Promise<void> {
  const c = client;
  client = undefined;
  await c?.stop();
}
