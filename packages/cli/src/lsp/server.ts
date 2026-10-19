import { homedir } from 'node:os';
import {
  DidChangeWatchedFilesNotification, MessageType, TextDocumentSyncKind,
  type Connection, type Diagnostic, type InitializeParams, type InitializeResult,
} from 'vscode-languageserver/node';
import {
  buildCaBundle, buildCatalog, createFetch, DEFAULT_CONFIG, defaultCacheDir, INVENTORY_CHANGED, INVENTORY_REQUEST, SERVER_COMMANDS, todayIso,
  type Catalog, type DisplaySettings, type InventoryPayload, type loadCatalog,
} from '@eol-scan/core';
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
  let checkTimer: NodeJS.Timeout | undefined;
  let checking = false;

  const addFolder = (uri: string, name: string): void => {
    if (!folders.has(uri)) folders.set(uri, newFolder(uri, name, structuredClone(DEFAULT_CONFIG)));
  };

  const send = (map: Map<string, Diagnostic[]>): void => {
    for (const [uri, diagnostics] of map) void connection.sendDiagnostics({ uri, diagnostics });
  };

  // Returns true when the catalog (or its availability) changed in a way that needs a rescan.
  async function loadCat(): Promise<boolean> {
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
        if (message !== lastError) void connection.sendNotification('window/showMessage', { type: MessageType.Error, message: `eol-scan: ${message}` });
      } else {
        // Keep serving the catalog we have; record why the refresh failed.
        catalogInfo = { ...catalogInfo, warning: message };
      }
      lastError = message;
      return false;
    }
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
    void connection.sendNotification(INVENTORY_CHANGED);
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
    if (watchDynamic) {
      try {
        await connection.client.register(DidChangeWatchedFilesNotification.type, { watchers: watcherGlobs().map((globPattern) => ({ globPattern })) });
      } catch (e) {
        connection.console.warn(`Could not register file watchers: ${errorText(e)}`);
      }
    }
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
    display = { ...display, ...settings, ...(settings.severity ? { severity: { ...display.severity, ...settings.severity } } : {}) };
    for (const f of folders.values()) publish(f);
  });

  connection.onRequest(INVENTORY_REQUEST, (): InventoryPayload => ({
    folders: [...folders.values()].map((f) => ({
      uri: f.uri, name: f.name, ...(f.configPath !== undefined ? { configPath: f.configPath } : {}), items: f.items, errors: f.errors,
    })),
    catalog: catalogInfo,
  }));

  const stop = (): void => {
    if (checkTimer) clearInterval(checkTimer);
    for (const f of folders.values()) if (f.timer) clearTimeout(f.timer);
  };
  connection.onShutdown(stop);
  connection.onExit(stop);

  connection.listen();
}
