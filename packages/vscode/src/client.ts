import { INVENTORY_CHANGED, INVENTORY_REQUEST, type DisplaySettings, type InventoryPayload } from '@eol-scan/core';
import * as vscode from 'vscode';
import { LanguageClient, Trace, TransportKind, type LanguageClientOptions, type ServerOptions } from 'vscode-languageclient/node';
import { dropServerIgnoreAction } from './code-action-filter.js';
import type { InventoryStore } from './inventory-store.js';
import { displaySettingsFrom, displaySettingsListener } from './settings.js';

export function readDisplaySettings(): DisplaySettings {
  return displaySettingsFrom(vscode.workspace.getConfiguration('eol'));
}

const TRACE: Record<string, Trace> = { off: Trace.Off, messages: Trace.Messages, verbose: Trace.Verbose };

export function createClient(context: vscode.ExtensionContext, store: InventoryStore): LanguageClient {
  const cfg = vscode.workspace.getConfiguration('eol');
  const custom = cfg.get<string>('serverPath', '');
  const serverOptions: ServerOptions = {
    module: custom || context.asAbsolutePath('dist/server.js'),
    transport: TransportKind.stdio,
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: 'file' }],
    initializationOptions: readDisplaySettings(),
    middleware: {
      provideCodeActions: async (document, range, ctx, token, next) => {
        const actions = await next(document, range, ctx, token);
        return actions ? dropServerIgnoreAction(actions as { title: string }[]) as typeof actions : actions;
      },
    },
  };
  const client = new LanguageClient('eol-scan', 'eol-scan', serverOptions, clientOptions);
  client.onNotification(INVENTORY_CHANGED, () => { void pull(client, store); });
  // Not `synchronize.configurationSection`: that sends package.json defaults too, overriding `.eolrc.toml` severities.
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(displaySettingsListener(readDisplaySettings, (payload) => {
    if (client.isRunning()) client.sendNotification('workspace/didChangeConfiguration', payload).catch(() => undefined);
  })));
  return client;
}

/** Start the client, then fetch the first inventory snapshot. */
export async function startClient(client: LanguageClient, store: InventoryStore): Promise<void> {
  await client.start();
  await client.setTrace(TRACE[vscode.workspace.getConfiguration('eol').get<string>('trace.server', 'off')] ?? Trace.Off);
  await pull(client, store);
}

async function pull(client: LanguageClient, store: InventoryStore): Promise<void> {
  try {
    store.set(await client.sendRequest<InventoryPayload>(INVENTORY_REQUEST));
  } catch (e) {
    client.warn(`eol-scan: could not fetch inventory: ${e instanceof Error ? e.message : String(e)}`);
  }
}
