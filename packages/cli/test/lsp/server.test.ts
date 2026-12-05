import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import { CatalogUnavailableError, INVENTORY_CHANGED, INVENTORY_REQUEST, type CatalogLoad, type InventoryPayload, type loadCatalog } from '@eol-scan/core';
import { newFolder, watcherGlobs } from '../../src/lsp/workspace.js';
import { DEFAULT_CONFIG } from '@eol-scan/core';
import { fixtureCatalog } from '../helpers.js';
import { repo, startTestClient, uri, type TestClient } from './client.js';

const clients: TestClient[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const start = async (opts?: Parameters<typeof startTestClient>[0]): Promise<TestClient> => {
  const c = await startTestClient(opts);
  clients.push(c);
  return c;
};
function tmpCopy(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'eol-lsp-'));
  dirs.push(dir);
  cpSync(repo(name), dir, { recursive: true });
  return dir;
}
const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('watcherGlobs', () => {
  it('covers .env, tfvars, tfstate, config.include and included GitLab files', () => {
    const f = newFolder('file:///w', 'w', structuredClone(DEFAULT_CONFIG));
    f.config.include = ['k8s/**/*.yaml'];
    f.watch = ['ci/build.yml', 'ci/no-findings.yml'];
    const g = watcherGlobs([f]);
    for (const x of ['**/.env*', '**/*.tfvars', '**/*.tfvars.json', '**/*.tfstate', '**/k8s/**/*.yaml', '**/ci/build.yml', '**/ci/no-findings.yml']) expect(g).toContain(x);
  });
});

describe('watcher registration', () => {
  it('two concurrent rescans after a config.include change register one new set', async () => {
    const dir = tmpCopy('basic');
    const calls: string[] = [];
    const c = await start({ rootUri: uri(dir), onCapability: async (kind) => { calls.push(kind); await settle(40); } });
    await c.nextNotification(INVENTORY_CHANGED);
    await settle(300);
    const before = calls.length;
    writeFileSync(join(dir, '.eolrc.toml'), 'include = ["k8s/**/*.yaml"]\n');
    await Promise.all([
      c.sendRequest('workspace/executeCommand', { command: 'eol.server.rescan' }),
      c.sendRequest('workspace/executeCommand', { command: 'eol.server.rescan' }),
    ]);
    await settle(300);
    expect(calls.slice(before)).toEqual(['register', 'unregister']);
  });
});

describe('eol-lsp', () => {
  it('publishes diagnostics for the workspace after initialized', async () => {
    const c = await start({ rootUri: uri(repo('basic')), initializationOptions: { offline: true } });
    const diag = await c.nextDiagnostics(uri(repo('basic'), '.nvmrc'));
    expect(diag[0]!.code).toBe('EOL001');
    expect(diag[0]!.severity).toBe(DiagnosticSeverity.Error);
  });

  it('eol/inventory returns folders and catalog info', async () => {
    const c = await start({ rootUri: uri(repo('basic')) });
    await c.nextDiagnostics(uri(repo('basic'), '.nvmrc'));
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    expect(inv.folders[0]!.items.map((i) => i.file)).toContain('.nvmrc');
    expect(inv.catalog.stale).toBe(false);
    expect(inv.catalog.fetchedAt).toBe('2026-10-19T00:00:00.000Z');
  });

  it('rescans on watched file change, debounced', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir) });
    expect((await c.nextDiagnostics(nvmrc))[0]!.code).toBe('EOL001');
    await c.nextNotification(INVENTORY_CHANGED); // initial scan

    writeFileSync(join(dir, '.nvmrc'), '24\n');
    const change = { changes: [{ uri: nvmrc, type: 2 }] };
    await c.sendNotification('workspace/didChangeWatchedFiles', change);
    await settle(5);
    await c.sendNotification('workspace/didChangeWatchedFiles', change);

    expect(await c.nextDiagnostics(nvmrc)).toEqual([]);
    await c.nextNotification(INVENTORY_CHANGED);
    // Give an (incorrect) second debounce timer room to fire, then flush with a round trip.
    await settle(20);
    await c.sendRequest(INVENTORY_REQUEST);
    expect(c.pendingNotifications(INVENTORY_CHANGED)).toBe(0);
  });

  it('clears diagnostics for files that no longer have findings', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir) });
    expect((await c.nextDiagnostics(nvmrc)).length).toBeGreaterThan(0);
    await c.nextNotification(INVENTORY_CHANGED);

    writeFileSync(join(dir, '.nvmrc'), '24\n');
    await c.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: nvmrc, type: 2 }] });
    expect(await c.nextDiagnostics(nvmrc)).toEqual([]);
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    expect(inv.folders[0]!.items.some((i) => i.file === '.nvmrc' && i.tier === 'red')).toBe(false);
  });

  it('multi-root: each folder uses its own .eolrc.toml', async () => {
    const a = tmpCopy('basic');
    const b = tmpCopy('basic');
    writeFileSync(join(a, '.eolrc.toml'), '[[ignore]]\nproduct = "nodejs"\nreason = "pinned for legacy build"\n');
    const c = await start({ folders: [{ uri: uri(a), name: 'a' }, { uri: uri(b), name: 'b' }] });
    expect((await c.nextDiagnostics(uri(b, '.nvmrc')))[0]!.code).toBe('EOL001');
    await c.nextNotification(INVENTORY_CHANGED);
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    const fa = inv.folders.find((f) => f.uri === uri(a))!;
    const fb = inv.folders.find((f) => f.uri === uri(b))!;
    expect(fa.configPath).toBe(join(a, '.eolrc.toml'));
    expect(fb.configPath).toBeUndefined();
    expect(fa.items.find((i) => i.file === '.nvmrc')!.ignoredBy).toMatchObject({ kind: 'config' });
    expect(fb.items.find((i) => i.file === '.nvmrc')!.ignoredBy).toBeUndefined();
  });

  it('invalid .eolrc.toml → diagnostic on config file and defaults used', async () => {
    const dir = tmpCopy('bad-config');
    const c = await start({ rootUri: uri(dir) });
    const cfg = await c.nextDiagnostics(uri(dir, '.eolrc.toml'));
    expect(cfg[0]).toMatchObject({ severity: DiagnosticSeverity.Error, source: 'eol-scan' });
    const nv = await c.nextDiagnostics(uri(dir, '.nvmrc'));
    expect(nv[0]!.code).toBe('EOL001'); // defaults applied
  });

  it('catalog unavailable → window/showMessage error and inventory.catalog.error set', async () => {
    const failing: typeof loadCatalog = async () => { throw new CatalogUnavailableError('No cached catalog and the network is unreachable'); };
    const c = await start({ rootUri: uri(repo('basic')), loadCatalog: failing });
    const msg = await c.nextNotification<{ type: number; message: string }>('window/showMessage');
    expect(msg.type).toBe(1);
    expect(msg.message).toContain('No cached catalog');
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    expect(inv.catalog.error).toContain('No cached catalog');
    expect(inv.folders[0]!.items).toEqual([]);
  });

  it('display severity override via workspace/didChangeConfiguration re-publishes', async () => {
    const nvmrc = uri(repo('basic'), '.nvmrc');
    const c = await start({ rootUri: uri(repo('basic')) });
    expect((await c.nextDiagnostics(nvmrc))[0]!.severity).toBe(DiagnosticSeverity.Error);
    await c.sendNotification('workspace/didChangeConfiguration', { settings: { eol: { severity: { red: 'warning' } } } });
    const next = await c.nextDiagnostics(nvmrc);
    expect(next[0]!.severity).toBe(DiagnosticSeverity.Warning);
    expect(next[0]!.code).toBe('EOL001');
  });

  it('re-checks catalog when TTL expires (catalogCheckMs)', async () => {
    let calls = 0;
    const stub: typeof loadCatalog = async (): Promise<CatalogLoad> => {
      calls += 1;
      return { raw: fixtureCatalog, fetchedAt: calls === 1 ? '2026-10-19T00:00:00.000Z' : '2026-10-19T06:00:00.000Z', stale: false };
    };
    const c = await start({ rootUri: uri(repo('basic')), loadCatalog: stub, catalogCheckMs: 30 });
    await c.nextNotification(INVENTORY_CHANGED); // initial scan
    await c.nextNotification(INVENTORY_CHANGED); // rescan because fetchedAt changed
    expect(calls).toBeGreaterThanOrEqual(2);
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    expect(inv.catalog.fetchedAt).toBe('2026-10-19T06:00:00.000Z');
  });

  it('recovers when a publish fails: a later rescan of that folder still publishes', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir), failSendOnce: true });
    // The initial publish threw once (first diagnostics lost); the server must stay alive and usable.
    await c.nextNotification(INVENTORY_CHANGED);
    writeFileSync(join(dir, '.nvmrc'), '24\n');
    await c.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: nvmrc, type: 2 }] });
    await c.nextNotification(INVENTORY_CHANGED);
    const inv: InventoryPayload = await c.sendRequest(INVENTORY_REQUEST);
    expect(inv.folders[0]!.items.some((i) => i.file === '.nvmrc' && i.tier === 'red')).toBe(false);
    // diagnostics for the other file in the folder were published by the recovered rescan
    expect((await c.nextDiagnostics(uri(dir, '.python-version'))).length).toBeGreaterThan(0);
  });

  it('didChangeConfiguration replaces severity overrides (a removed setting falls back to .eolrc.toml)', async () => {
    const nvmrc = uri(repo('basic'), '.nvmrc');
    const py = uri(repo('basic'), '.python-version');
    const c = await start({ rootUri: uri(repo('basic')) });
    await c.nextDiagnostics(nvmrc);
    await c.nextDiagnostics(py);
    await c.sendNotification('workspace/didChangeConfiguration', { settings: { eol: { severity: { red: 'hint' } } } });
    expect((await c.nextDiagnostics(nvmrc))[0]!.severity).toBe(DiagnosticSeverity.Hint);
    await c.nextDiagnostics(py);
    await c.sendNotification('workspace/didChangeConfiguration', { settings: { eol: { severity: { orange: 'error' } } } });
    expect((await c.nextDiagnostics(nvmrc))[0]!.severity).toBe(DiagnosticSeverity.Error); // red override removed → config default
    expect((await c.nextDiagnostics(py))[0]!.severity).toBe(DiagnosticSeverity.Error);
    await c.sendNotification('workspace/didChangeConfiguration', { settings: { eol: { severity: {} } } });
    expect((await c.nextDiagnostics(nvmrc))[0]!.severity).toBe(DiagnosticSeverity.Error);
    expect((await c.nextDiagnostics(py))[0]!.severity).not.toBe(DiagnosticSeverity.Error); // orange back to its config severity
  });

  it('a timed-out wait does not consume the next matching message', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir) });
    await c.nextDiagnostics(nvmrc);
    await c.nextNotification(INVENTORY_CHANGED);
    await expect(c.nextNotification(INVENTORY_CHANGED, 30)).rejects.toThrow(/timed out/);
    writeFileSync(join(dir, '.nvmrc'), '24\n');
    await c.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: nvmrc, type: 2 }] });
    // The abandoned waiter must not have swallowed this one.
    await c.nextNotification(INVENTORY_CHANGED);
  });
});
