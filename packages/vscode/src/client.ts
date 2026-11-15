import { INVENTORY_CHANGED, INVENTORY_REQUEST, type DisplaySettings, type InventoryPayload } from '@eol-scan/core';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import { LanguageClient, Trace, type LanguageClientOptions, type ServerOptions } from 'vscode-languageclient/node';
import { dropServerIgnoreAction } from './code-action-filter.js';
import type { InventoryStore } from './inventory-store.js';
import { createWorkerTransports } from './worker-transport.js';

export function readDisplaySettings(): DisplaySettings {
  const cfg = vscode.workspace.getConfiguration('eol');
  return {
    severity: {
      red: cfg.get('severity.red', 'error'),
      yellow: cfg.get('severity.yellow', 'warning'),
      orange: cfg.get('severity.orange', 'information'),
    },
    offline: cfg.get('offline', false),
  } as DisplaySettings;
}

const TRACE: Record<string, Trace> = { off: Trace.Off, messages: Trace.Messages, verbose: Trace.Verbose };

/** Catalog cache: `EOL_SCAN_CACHE_DIR` if set (as for the CLI), else the extension's global storage. */
export function catalogCacheDir(context: Pick<vscode.ExtensionContext, 'globalStorageUri'>, env: NodeJS.ProcessEnv = process.env): string {
  return env['EOL_SCAN_CACHE_DIR'] || context.globalStorageUri.fsPath;
}

export function createClient(context: vscode.ExtensionContext, store: InventoryStore): LanguageClient {
  // The WASM server runs in a worker thread. LanguageClient calls this again to restart it after a
  // crash (worker exit/error, or eol/fatal from a panic).
  const serverOptions: ServerOptions = async () => {
    const worker = new Worker(context.asAbsolutePath('dist/wasm-worker.cjs'), { workerData: { cacheDir: catalogCacheDir(context) } });
    return createWorkerTransports(worker, {
      onFatal: (message) => {
        void vscode.window.showErrorMessage(`eol-scan: the language server crashed and is being restarted. ${message.replace(/\s+/g, ' ').slice(0, 300)}`);
      },
    });
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: 'file' }],
    initializationOptions: readDisplaySettings(),
    synchronize: { configurationSection: 'eol' },
    middleware: {
      provideCodeActions: async (document, range, ctx, token, next) => {
        const actions = await next(document, range, ctx, token);
        return actions ? dropServerIgnoreAction(actions as { title: string }[]) as typeof actions : actions;
      },
    },
  };
  const client = new LanguageClient('eol-scan', 'eol-scan', serverOptions, clientOptions);
  client.onNotification(INVENTORY_CHANGED, () => { void pull(client, store); });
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
