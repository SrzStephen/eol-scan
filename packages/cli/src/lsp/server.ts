import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  DidChangeWatchedFilesNotification, MessageType, ResponseError, ShowDocumentRequest, TextDocumentSyncKind,
  type CodeAction, type CodeActionParams, type Connection, type Diagnostic, type InitializeParams, type InitializeResult,
} from 'vscode-languageserver/node';
import {
  buildCaBundle, buildCatalog, createFetch, DEFAULT_CONFIG, defaultCacheDir, INVENTORY_CHANGED, INVENTORY_REQUEST, SERVER_COMMANDS, todayIso,
  type AddIgnoreArgs, type Catalog, type DisplaySettings, type InventoryPayload, type loadCatalog,
} from '@eol-scan/core';
import { codeActionsFor } from './code-actions.js';
import { executeAddIgnore, readConfigText } from './commands.js';
import { clearFolder, folderDiagnostics, newFolder, reloadConfig, scanFolder, watcherGlobs, type FolderState } from './workspace.js';

export interface ServerDeps {
  loadCatalog: typeof loadCatalog;
  now: () => Date;
  env: Record<string, string | undefined>;
  debounceMs?: number;
  catalogCheckMs?: number;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function startServer(connection: Connection, deps: ServerDeps): void {
  const debounceMs = deps.debounceMs ?? 300;
  const folders = new Map<string, FolderState>();
  let display: DisplaySettings = {};
  let catalog: Catalog | undefined;
  let catalogInfo: InventoryPayload['catalog'] = { stale: false };
  let lastError: string | undefined;
  let watchDynamic = false;
  let watching: { globs: string; dispose(): unknown } | undefined;
  let checkTimer: NodeJS.Timeout | undefined;
  let checking = false;

  const addFolder = (uri: string, name: string): void => {
    if (!folders.has(uri)) folders.set(uri, newFolder(uri, name, structuredClone(DEFAULT_CONFIG)));
  };

  // Notifications are fire-and-forget; a failed write (e.g. closed connection) must not become an unhandled rejection.
  const notify = (method: string, params?: unknown): void => {
    const log = (e: unknown): void => connection.console.error(`eol-scan: notification ${method} failed: ${errorText(e)}`);
    try { void Promise.resolve(connection.sendNotification(method, params)).catch(log); } catch (e) { log(e); }
  };

  const send = (map: Map<string, Diagnostic[]>): void => {
    for (const [uri, diagnostics] of map) {
      // A send can throw synchronously or return a rejected promise; neither may escape or stop the other sends.
      try {
        void Promise.resolve(connection.sendDiagnostics({ uri, diagnostics })).catch((e: unknown) => {
          connection.console.error(`eol-scan: publishing diagnostics for ${uri} failed: ${errorText(e)}`);
        });
      } catch (e) {
        connection.console.error(`eol-scan: publishing diagnostics for ${uri} failed: ${errorText(e)}`);
      }
    }
  };

  // Returns true when the catalog (or its availability) changed in a way that needs a rescan.
  async function loadCat(forceRefresh = false): Promise<boolean> {
    const first = [...folders.values()][0]?.config ?? DEFAULT_CONFIG;
    const previous = catalogInfo.fetchedAt;
    const hadCatalog = catalog !== undefined;
    try {
      const bundle = buildCaBundle({ env: deps.env });
      const loaded = await deps.loadCatalog({
        dir: defaultCacheDir(deps.env, process.platform, homedir()),
        ttlHours: first.cacheTtlHours,
        apiBaseUrl: first.apiBaseUrl,
        fetch: createFetch(bundle.ca, deps.env),
        now: deps.now,
        ...(display.offline ? { offline: true } : {}),
        ...(forceRefresh ? { refresh: true } : {}),
      });
      const changed = !hadCatalog || loaded.fetchedAt !== previous;
      if (changed) catalog = buildCatalog(loaded.raw);
      catalogInfo = { fetchedAt: loaded.fetchedAt, stale: loaded.stale, ...(loaded.warning !== undefined ? { warning: loaded.warning } : {}) };
      lastError = undefined;
      return changed;
    } catch (e) {
      const message = errorText(e);
      if (catalog === undefined) {
        catalogInfo = { stale: false, error: message };
        if (message !== lastError) notify('window/showMessage', { type: MessageType.Error, message: `eol-scan: ${message}` });
      } else {
        // Keep serving the catalog we have; record why the refresh failed.
        catalogInfo = { ...catalogInfo, warning: message };
      }
      lastError = message;
      return false;
    }
  }

  // The watched set depends on each folder's config.include and on files findings were read from, so it is
  // re-registered after scans when it changed.
  // Serialised: overlapping scans must not both pass the "changed" check and register twice.
  let watchChain: Promise<void> = Promise.resolve();
  function syncWatchers(): Promise<void> {
    watchChain = watchChain.then(async () => {
      if (!watchDynamic) return;
      const globs = watcherGlobs(folders.values());
      const key = globs.join('\n');
      if (watching?.globs === key) return;
      try {
        const next = await connection.client.register(DidChangeWatchedFilesNotification.type, { watchers: globs.map((globPattern) => ({ globPattern })) });
        const old = watching;
        watching = { globs: key, dispose: () => next.dispose() };
        await old?.dispose();
      } catch (e) {
        connection.console.warn(`Could not register file watchers: ${errorText(e)}`);
      }
    });
    return watchChain;
  }

  function publish(f: FolderState): void {
    send(folderDiagnostics(f, display.severity));
  }

  function rescan(f: FolderState): Promise<void> {
    f.chain = f.chain.then(async () => {
     try {
      reloadConfig(f, DEFAULT_CONFIG);
      if (catalog) {
        try { await scanFolder(f, catalog, todayIso(deps.now())); } catch (e) { f.items = []; f.errors = [{ file: '', message: errorText(e) }]; }
      } else {
        f.items = [];
        f.errors = [];
      }
      publish(f);
     } catch (e) {
      // Keep the chain usable: a failed scan or publish must not block later rescans of this folder.
      connection.console.error(`eol-scan: rescan of ${f.uri} failed: ${errorText(e)}`);
     }
    });
    return f.chain;
  }

  async function refresh(list: FolderState[]): Promise<void> {
    await Promise.all(list.map(rescan));
    notify(INVENTORY_CHANGED);
    await syncWatchers();
  }

  function schedule(f: FolderState): void {
    if (f.timer) clearTimeout(f.timer);
    f.timer = setTimeout(() => { delete f.timer; void refresh([f]); }, debounceMs);
  }

  async function checkCatalog(): Promise<void> {
    if (checking || !catalog && folders.size === 0) return;
    checking = true;
    try {
      if (await loadCat()) await refresh([...folders.values()]);
    } catch (e) {
      connection.console.error(`eol-scan: catalog check failed: ${errorText(e)}`);
    } finally {
      checking = false;
    }
  }

  connection.onInitialize((params: InitializeParams): InitializeResult => {
    display = (params.initializationOptions ?? {}) as DisplaySettings;
    watchDynamic = params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration === true;
    if (params.workspaceFolders?.length) for (const f of params.workspaceFolders) addFolder(f.uri, f.name);
    else if (params.rootUri) addFolder(params.rootUri, params.rootUri.split('/').pop() ?? 'root');
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.None,
        codeActionProvider: true,
        executeCommandProvider: { commands: Object.values(SERVER_COMMANDS) },
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
      },
    };
  });

  connection.onInitialized(async () => {
    await syncWatchers(); // baseline watchers; refined after the first scan
    for (const f of folders.values()) reloadConfig(f, DEFAULT_CONFIG);
    try {
      await loadCat();
      await refresh([...folders.values()]);
    } catch (e) {
      connection.console.error(`eol-scan: initial scan failed: ${errorText(e)}`);
    }
    checkTimer = setInterval(() => { void checkCatalog(); }, deps.catalogCheckMs ?? 3_600_000);
    checkTimer.unref();
    connection.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const r of e.removed) {
        const f = folders.get(r.uri);
        if (f) { if (f.timer) clearTimeout(f.timer); send(clearFolder(f)); folders.delete(r.uri); }
      }
      const added = e.added.map((a) => { addFolder(a.uri, a.name); return folders.get(a.uri)!; });
      void refresh(added.length > 0 ? added : []);
    });
  });

  connection.onDidChangeWatchedFiles((e) => {
    for (const change of e.changes) {
      for (const f of folders.values()) {
        if (change.uri.startsWith(`${f.uri.replace(/\/+$/, '')}/`)) schedule(f);
      }
    }
  });

  connection.onDidChangeConfiguration((e) => {
    const settings = (e.settings as { eol?: DisplaySettings } | null | undefined)?.eol;
    if (!settings) return;
    // The client sends the complete set of user-set display settings each time: replace, so a removed setting
    // stops overriding `.eolrc.toml` instead of lingering.
    display = settings;
    for (const f of folders.values()) publish(f);
  });

  connection.onRequest(INVENTORY_REQUEST, (): InventoryPayload => ({
    folders: [...folders.values()].map((f) => ({
      uri: f.uri, name: f.name, ...(f.configPath !== undefined ? { configPath: f.configPath } : {}), items: f.items, errors: f.errors,
    })),
    catalog: catalogInfo,
  }));

  connection.onCodeAction((params: CodeActionParams): CodeAction[] => {
    if (params.context.diagnostics.length === 0) return [];
    let text = '';
    try { text = readFileSync(fileURLToPath(params.textDocument.uri), 'utf8'); } catch { /* indentation falls back to none */ }
    return codeActionsFor(params.context.diagnostics, params.textDocument.uri, text);
  });

  connection.onExecuteCommand(async (params) => {
    const all = (): FolderState[] => [...folders.values()];
    switch (params.command) {
      case SERVER_COMMANDS.refresh:
        await loadCat(true);
        await refresh(all());
        return null;
      case SERVER_COMMANDS.rescan:
        await refresh(all());
        return null;
      case SERVER_COMMANDS.addIgnore: {
        const args = params.arguments?.[0] as AddIgnoreArgs | undefined;
        if (!args?.folderUri) throw new ResponseError(-32602, 'eol.server.addIgnore requires a folderUri argument');
        const path = executeAddIgnore(args, {
          read: readConfigText,
          write: (p, c) => writeFileSync(p, c),
        });
        const f = folders.get(args.folderUri) ?? all().find((x) => x.uri.replace(/\/+$/, '') === args.folderUri.replace(/\/+$/, ''));
        if (f) await refresh([f]);
        return path;
      }
      case SERVER_COMMANDS.openUrl: {
        const url = params.arguments?.[0];
        if (typeof url !== 'string') throw new ResponseError(-32602, 'eol.server.openUrl requires a URL argument');
        await connection.sendRequest(ShowDocumentRequest.type, { uri: url, external: true });
        return null;
      }
      default:
        throw new ResponseError(-32601, `Unknown command: ${params.command}`);
    }
  });

  const stop = (): void => {
    if (checkTimer) clearInterval(checkTimer);
    for (const f of folders.values()) if (f.timer) clearTimeout(f.timer);
  };
  connection.onShutdown(stop);
  connection.onExit(stop);

  connection.listen();
}
