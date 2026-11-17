import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import {
  createConnection, createMessageConnection, ProposedFeatures, StreamMessageReader, StreamMessageWriter,
  type Diagnostic, type MessageConnection,
} from 'vscode-languageserver/node';
import type { CatalogLoad, loadCatalog } from '@eol-scan/core';
import { startServer } from '../../src/lsp/server.js';
import { fixtureCatalog } from '../helpers.js';

export { repo } from '../helpers.js';

export const uri = (dir: string, ...rest: string[]): string => pathToFileURL(join(dir, ...rest)).href;

export const okCatalog: typeof loadCatalog = async (): Promise<CatalogLoad> => ({ raw: fixtureCatalog, fetchedAt: '2026-10-19T00:00:00.000Z', stale: false });

export interface TestClientOptions {
  rootUri?: string;
  folders?: { uri: string; name: string }[];
  initializationOptions?: unknown;
  loadCatalog?: typeof loadCatalog;
  catalogCheckMs?: number;
  timeoutMs?: number;
  /** Make the server's next sendDiagnostics throw once (simulates a failing publish). */
  failSendOnce?: boolean;
  /** Make the server's next sendDiagnostics return a rejected promise once (simulates a failed transport write). */
  rejectSendOnce?: boolean;
  /** Observe (and optionally delay) capability registration requests. */
  onCapability?: CapabilityHook;
}

/** Called for each client/registerCapability (`register`) and client/unregisterCapability (`unregister`) request. */
export type CapabilityHook = (kind: 'register' | 'unregister', params: unknown) => Promise<void> | void;

export interface TestClient {
  connection: MessageConnection;
  sendRequest<T = unknown>(method: string, params?: unknown): Promise<T>;
  sendNotification(method: string, params?: unknown): Promise<void>;
  /** Resolves with the next unconsumed publishDiagnostics for the uri; fails after the timeout instead of hanging. */
  nextDiagnostics(uri: string): Promise<Diagnostic[]>;
  nextNotification<T = unknown>(method: string, timeoutMs?: number): Promise<T>;
  nextDiagnosticsWithin(uri: string, timeoutMs: number): Promise<Diagnostic[]>;
  pendingNotifications(method: string): number;
  /** Resolves with the params of the next window/showDocument request the server made. */
  nextShowDocument(): Promise<{ uri: string; external?: boolean }>;
  dispose(): void;
}

export async function startTestClient(opts: TestClientOptions = {}): Promise<TestClient> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const serverConn = createConnection(ProposedFeatures.all, new StreamMessageReader(toServer), new StreamMessageWriter(toClient));
  if (opts.failSendOnce) {
    const real = serverConn.sendDiagnostics.bind(serverConn);
    let failed = false;
    serverConn.sendDiagnostics = (p) => { if (!failed) { failed = true; throw new Error('simulated publish failure'); } return real(p); };
  }
  if (opts.rejectSendOnce) {
    const real = serverConn.sendDiagnostics.bind(serverConn);
    let failed = false;
    serverConn.sendDiagnostics = (p) => { if (!failed) { failed = true; return Promise.reject(new Error('simulated rejected publish')); } return real(p); };
  }
  startServer(serverConn, {
    loadCatalog: opts.loadCatalog ?? okCatalog,
    now: () => new Date(2026, 9, 19),
    env: {},
    debounceMs: 20,
    ...(opts.catalogCheckMs !== undefined ? { catalogCheckMs: opts.catalogCheckMs } : {}),
  });
  const client = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));

  // Everything the server sends is buffered, so a test can consume it afterwards without racing the server.
  const queues = new Map<string, unknown[]>();
  const waiters = new Map<string, ((v: unknown) => void)[]>();
  const push = (key: string, value: unknown): void => {
    const w = waiters.get(key)?.shift();
    if (w) w(value);
    else queues.set(key, [...(queues.get(key) ?? []), value]);
  };
  const take = <T>(key: string, label: string, ms = timeoutMs): Promise<T> => {
    const q = queues.get(key);
    if (q && q.length > 0) return Promise.resolve(q.shift() as T);
    return new Promise<T>((resolve, reject) => {
      const list = waiters.get(key) ?? [];
      const waiter = (v: unknown): void => { clearTimeout(timer); resolve(v as T); };
      const timer = setTimeout(() => {
        const i = list.indexOf(waiter);
        if (i >= 0) list.splice(i, 1);
        reject(new Error(`timed out after ${ms}ms waiting for ${label}`));
      }, ms);
      list.push(waiter);
      waiters.set(key, list);
    });
  };

  client.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: Diagnostic[] }) => push(`diag:${p.uri}`, p.diagnostics));
  client.onNotification('window/showMessage', (p: unknown) => push('note:window/showMessage', p));
  client.onNotification('eol/inventoryChanged', (p: unknown) => push('note:eol/inventoryChanged', p));
  client.onRequest('window/showDocument', (p: unknown) => { push('req:window/showDocument', p); return { success: true }; });
  client.onRequest('client/registerCapability', async (p: unknown) => { await opts.onCapability?.('register', p); return null; });
  client.onRequest('client/unregisterCapability', async (p: unknown) => { await opts.onCapability?.('unregister', p); return null; });
  client.onRequest('workspace/configuration', () => []);
  client.listen();

  const folders = opts.folders ?? (opts.rootUri !== undefined ? [{ uri: opts.rootUri, name: 'root' }] : []);
  await client.sendRequest('initialize', {
    processId: null,
    rootUri: folders[0]?.uri ?? null,
    workspaceFolders: folders,
    capabilities: { workspace: { workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true }, didChangeConfiguration: { dynamicRegistration: true } } },
    initializationOptions: opts.initializationOptions,
  });
  await client.sendNotification('initialized', {});

  return {
    connection: client,
    sendRequest: (method, params) => client.sendRequest(method, params),
    sendNotification: (method, params) => client.sendNotification(method, params),
    nextDiagnostics: (u) => take<Diagnostic[]>(`diag:${u}`, `diagnostics for ${u}`),
    nextNotification: (m, ms) => take(`note:${m}`, `notification ${m}`, ms),
    nextDiagnosticsWithin: (u, ms) => take<Diagnostic[]>(`diag:${u}`, `diagnostics for ${u}`, ms),
    nextShowDocument: () => take('req:window/showDocument', 'window/showDocument'),
    pendingNotifications: (m) => queues.get(`note:${m}`)?.length ?? 0,
    dispose() { client.dispose(); serverConn.dispose(); toServer.destroy(); toClient.destroy(); },
  };
}
