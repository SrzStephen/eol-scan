// Runs the packaged worker (dist/wasm-worker.cjs + dist/eol_wasm_bg.wasm, built by `npm run build`)
// against a copy of docs/demo/project with a pre-seeded catalog cache, offline: real Node fs host,
// real TS catalog loader, real WASM server. No network. The substitute for the VS Code smoke test
// where VS Code cannot be downloaded; it also cross-checks the inventory against the native CLI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const pkg = fileURLToPath(new URL('../../', import.meta.url));
const repo = join(pkg, '../../');
const workerPath = join(pkg, 'dist/wasm-worker.cjs');

const workers = new Set();
after(() => Promise.all([...workers].map((w) => w.terminate())));

function workspace() {
  const scratch = mkdtempSync(join(tmpdir(), 'eol-worker-'));
  const ws = join(scratch, 'project');
  cpSync(join(repo, 'docs/demo/project'), ws, { recursive: true });
  mkdirSync(join(ws, '.git')); // stop config discovery at the workspace
  return { scratch, ws };
}

function seedCache(dir, fetchedAt = new Date().toISOString()) {
  mkdirSync(dir, { recursive: true });
  cpSync(join(repo, 'fixtures/catalog.json'), join(dir, 'catalog.json'));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ etag: null, fetchedAt, schemaVersion: '1.2.1', apiBaseUrl: 'https://endoflife.date/api/v1' }));
}

function start(cacheDir) {
  const w = new Worker(workerPath, { workerData: { cacheDir } });
  workers.add(w);
  const inbox = [];
  const waiters = [];
  w.on('message', (data) => {
    const m = JSON.parse(data);
    inbox.push(m);
    for (const wt of [...waiters]) if (wt.pred(m)) { waiters.splice(waiters.indexOf(wt), 1); wt.resolve(m); }
  });
  const exit = new Promise((r) => w.on('exit', r));
  let id = 0;
  const c = {
    inbox, exit,
    next(pred, ms = 10_000) {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const drop = () => { const i = waiters.indexOf(wt); if (i >= 0) waiters.splice(i, 1); };
        const timer = setTimeout(() => { drop(); reject(new Error(`timeout; inbox=${JSON.stringify(inbox).slice(0, 3000)}`)); }, ms).unref();
        const wt = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
        waiters.push(wt);
      });
    },
    request(method, params) { const rid = ++id; w.postMessage(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })); return c.next((m) => m.id === rid && !m.method); },
    notify(method, params) { w.postMessage(JSON.stringify({ jsonrpc: '2.0', method, params })); },
  };
  return c;
}

async function init(c, ws, initializationOptions = { offline: true }) {
  const uri = pathToFileURL(ws).href;
  await c.request('initialize', { processId: null, rootUri: uri, workspaceFolders: [{ uri, name: 'project' }], capabilities: {}, initializationOptions });
  c.notify('initialized', {});
  await c.next((m) => m.method === 'eol/inventoryChanged');
  return uri;
}

const diagnosticsFor = (c, uri) => c.inbox.filter((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri).at(-1)?.params.diagnostics;

test('diagnostics and inventory for docs/demo/project from the packaged worker', async () => {
  assert.ok(existsSync(workerPath) && existsSync(join(pkg, 'dist/eol_wasm_bg.wasm')), 'run `npm run build` first');
  const { scratch, ws } = workspace();
  const cache = join(scratch, 'cache');
  seedCache(cache);
  const c = start(cache);
  const uri = await init(c, ws);

  const nvmrc = diagnosticsFor(c, `${uri}/.nvmrc`);
  assert.equal(nvmrc[0].code, 'EOL001', JSON.stringify(nvmrc));
  for (const f of ['Dockerfile', 'docker-compose.yml', '.python-version']) {
    assert.ok(diagnosticsFor(c, `${uri}/${f}`)?.length > 0, `diagnostics for ${f}`);
  }
  const inv = (await c.request('eol/inventory')).result;
  assert.equal(inv.catalog.stale, false);
  assert.deepEqual(inv.folders[0].errors, []);

  // Same items as the native CLI on the same tree and catalog.
  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const cli = spawnSync('cargo', ['run', '-q', '-p', 'eol-cli', '--', '--format', 'json', '--offline', '--today', iso, ws], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, EOL_SCAN_CACHE_DIR: cache },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliItems = JSON.parse(cli.stdout).items;
  assert.ok(cliItems.length >= 5, cli.stdout.slice(0, 500));
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual([...inv.folders[0].items].sort(byId), [...cliItems].sort(byId));

  // addIgnore writes through the host's writeFileSync; the rescan drops the diagnostic.
  const d = nvmrc[0].data;
  const res = await c.request('workspace/executeCommand', { command: 'eol.server.addIgnore', arguments: [{ folderUri: uri, product: d.product, cycle: d.cycle }] });
  assert.equal(res.result, join(ws, '.eolrc.toml'));
  assert.match(readFileSync(join(ws, '.eolrc.toml'), 'utf8'), new RegExp(`product = "${d.product}"`));
  await c.next((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === `${uri}/.nvmrc` && m.params.diagnostics.length === 0);

  await c.request('shutdown');
  c.notify('exit');
  assert.equal(await c.exit, 0);
});

test('an expired cache offline is served stale; no cache offline is an error message', async () => {
  const { scratch, ws } = workspace();
  const cache = join(scratch, 'cache');
  seedCache(cache, '2020-01-01T00:00:00.000Z');
  const c = start(cache);
  await init(c, ws);
  const inv = (await c.request('eol/inventory')).result;
  assert.equal(inv.catalog.stale, true);
  assert.match(inv.catalog.warning, /days old \(offline mode\)/);
  assert.ok(inv.folders[0].items.length > 0);

  const empty = start(join(scratch, 'empty'));
  await init(empty, ws);
  const shown = await empty.next((m) => m.method === 'window/showMessage');
  assert.deepEqual(shown.params, { type: 1, message: 'eol-scan: No cached endoflife.date data is available and offline mode is on.' });
  empty.notify('exit');
  assert.equal(await empty.exit, 1);
});

test('a ~60 MB file is refused before it reaches WASM memory and reported as too large', async () => {
  const { scratch, ws } = workspace();
  // Sparse, all NUL bytes: if it were read, the engine would skip it silently as binary. Only the
  // host-side size check turns it into the too-large scan error.
  truncateSync(join(ws, '.nvmrc'), 60 * 1024 * 1024);
  const cache = join(scratch, 'cache');
  seedCache(cache);
  const c = start(cache);
  await init(c, ws);
  const inv = (await c.request('eol/inventory')).result;
  assert.deepEqual(inv.folders[0].errors, [{ file: '.nvmrc', message: 'File is too large to scan (over 50 MiB)' }]);
  assert.ok(inv.folders[0].items.some((i) => i.file === 'Dockerfile'));
  assert.ok(!c.inbox.some((m) => m.method === 'eol/fatal'));
  c.notify('exit');
  assert.equal(await c.exit, 1);
});
