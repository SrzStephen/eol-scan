import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { createClient, startClient } from './client.js';
import { InventoryStore } from './inventory-store.js';
import { createStatusBar } from './statusbar.js';

let client: LanguageClient | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const store = new InventoryStore();
  context.subscriptions.push(store, createStatusBar(store));
  client = createClient(context, store);
  await startClient(client, store);
}

export async function deactivate(): Promise<void> {
  const c = client;
  client = undefined;
  await c?.stop();
}
