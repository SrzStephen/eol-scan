// Drives the real eol-wasm module through a mock JS host (see harness.mjs).
// Run: node packages/vscode/scripts/build-wasm.mjs && node --test crates/eol-wasm/tests/node/
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';

const fixture = (name) => readFileSync(new URL(`../../../../fixtures/repos/basic/${name}`, import.meta.url), 'utf8');
const BASIC = { '/ws/basic/.nvmrc': fixture('.nvmrc'), '/ws/basic/.python-version': fixture('.python-version') };

const workers = new Set();
after(() => Promise.all([...workers].map((w) => w.terminate()))); // a failed test must not hang the run

function start(data) {
  const w = new Worker(new URL('./harness.mjs', import.meta.url), { workerData: data });
  workers.add(w);
  const inbox = [];
  const waiters = [];
  const push = (m) => {
    inbox.push(m);
    for (const wt of [...waiters]) if (wt.pred(m)) { waiters.splice(waiters.indexOf(wt), 1); wt.resolve(m); }
  };
  w.on('message', push);
  w.on('error', (e) => push({ workerError: String(e) }));
  let id = 0;
  const s = {
    inbox,
    send(msg) { w.postMessage({ lsp: { jsonrpc: '2.0', ...msg } }); },
    request(method, params) { const rid = ++id; s.send({ id: rid, method, params }); return s.next((m) => m.out?.id === rid && m.out.method === undefined).then((m) => m.out); },
    notify(method, params) { s.send({ method, params }); },
    next(pred, ms = 5000) {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const wt = { pred, resolve };
        waiters.push(wt);
        setTimeout(() => { waiters.splice(waiters.indexOf(wt), 1); reject(new Error(`timeout; inbox=${JSON.stringify(inbox).slice(0, 2000)}`)); }, ms).unref();
      });
    },
    notification: (method) => s.next((m) => m.out?.method === method && m.out.id === undefined).then((m) => m.out.params),
    raw(text) { w.postMessage({ raw: text }); },
    panic(message) { w.postMessage({ panic: message }); },
    stop: () => w.terminate(),
  };
  return s;
}

async function initialize(s, initializationOptions = {}) {
  const init = await s.request('initialize', { processId: null, rootUri: 'file:///ws/basic', capabilities: {}, initializationOptions });
  s.notify('initialized', {});
  return init;
}

test('publishes diagnostics for a fixture workspace and answers eol/inventory', async () => {
  const s = start({ files: BASIC, catalog: 'ok' });
  const init = await initialize(s, { offline: true });
  assert.equal(init.result.capabilities.codeActionProvider, true);
  const diag = await s.next((m) => m.out?.method === 'textDocument/publishDiagnostics' && m.out.params.uri === 'file:///ws/basic/.nvmrc');
  assert.equal(diag.out.params.diagnostics[0].code, 'EOL001');
  assert.equal(diag.out.params.diagnostics[0].severity, 1);
  await s.next((m) => m.cacheRead === 'meta.json');
  await s.notification('eol/inventoryChanged');
  const inv = (await s.request('eol/inventory')).result;
  assert.deepEqual(inv.catalog, { fetchedAt: '2026-10-19T00:00:00.000Z', stale: false });
  assert.ok(!s.inbox.some((m) => m.fetch), 'a fresh cache is served without fetching');
  assert.equal(inv.folders[0].uri, 'file:///ws/basic');
  assert.ok(inv.folders[0].items.some((i) => i.file === '.nvmrc' && i.tier === 'red'), JSON.stringify(inv.folders[0].items));
  await s.stop();
});

test('a stale catalog still yields diagnostics and reports stale: true with the warning', async () => {
  const s = start({ files: BASIC, catalog: 'stale' });
  await initialize(s);
  await s.notification('eol/inventoryChanged');
  const inv = (await s.request('eol/inventory')).result;
  assert.equal(inv.catalog.stale, true);
  assert.equal(inv.catalog.fetchedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(inv.catalog.warning, 'endoflife.date data is 291 days old (refresh failed: getaddrinfo ENOTFOUND endoflife.date)');
  const fetched = s.inbox.find((m) => m.fetch);
  assert.deepEqual(fetched.fetch, ['https://endoflife.date/api/v1/products/full', [['If-None-Match', '"e1"']]]);
  assert.ok(inv.folders[0].items.length > 0);
  await s.stop();
});

test('no catalog at all becomes a showMessage error and catalog.error', async () => {
  const s = start({ files: BASIC, catalog: 'fail' });
  await initialize(s, { offline: true });
  const shown = await s.notification('window/showMessage');
  assert.deepEqual(shown, { type: 1, message: 'eol-scan: No cached endoflife.date data is available and offline mode is on.' });
  await s.notification('eol/inventoryChanged');
  const inv = (await s.request('eol/inventory')).result;
  assert.deepEqual(inv.catalog, { stale: false, error: 'No cached endoflife.date data is available and offline mode is on.' });
  await s.stop();
});

test('host read errors pass through with their Node text (ENOENT probes, EACCES fails)', async () => {
  // ENOENT: .eolrc.toml is missing, so addIgnore creates it through writeFile.
  const s = start({ files: BASIC, catalog: 'ok' });
  await initialize(s);
  await s.notification('eol/inventoryChanged');
  const ok = await s.request('workspace/executeCommand', { command: 'eol.server.addIgnore', arguments: [{ folderUri: 'file:///ws/basic', product: 'nodejs' }] });
  assert.equal(ok.result, '/ws/basic/.eolrc.toml');
  const wrote = await s.next((m) => m.wrote);
  assert.equal(wrote.wrote[0], '/ws/basic/.eolrc.toml');
  assert.match(wrote.wrote[1], /product = "nodejs"/);
  await s.stop();

  // EACCES: the config exists but cannot be read; the host's message reaches the client.
  const t = start({ files: BASIC, unreadable: ['/ws/basic/.eolrc.toml'], catalog: 'ok' });
  await initialize(t);
  await t.notification('eol/inventoryChanged');
  const bad = await t.request('workspace/executeCommand', { command: 'eol.server.addIgnore', arguments: [{ folderUri: 'file:///ws/basic', product: 'nodejs' }] });
  assert.equal(bad.error.code, -32603);
  assert.match(bad.error.message, /EACCES: permission denied, open '\/ws\/basic\/\.eolrc\.toml'/);
  assert.ok(!t.inbox.some((m) => m.wrote), 'nothing written');
  await t.stop();
});

test('a panic reports window/logMessage then eol/fatal, then traps', async () => {
  const s = start({ files: BASIC, catalog: 'ok' });
  s.panic('boom for the test');
  const log = await s.next((m) => m.out?.method === 'window/logMessage');
  assert.equal(log.out.params.type, 1);
  assert.match(log.out.params.message, /language server panicked: .*boom for the test/s);
  const fatal = await s.next((m) => m.out?.method === 'eol/fatal');
  assert.match(fatal.out.params.message, /boom for the test/);
  assert.ok(s.inbox.indexOf(log) < s.inbox.indexOf(fatal), 'logMessage first');
  const crash = await s.next((m) => m.crash);
  assert.equal(crash.where, 'post_message');
  assert.match(crash.crash, /RuntimeError: unreachable/);
  await s.stop();
});

test('malformed input is logged, not fatal; exit reports the LSP exit code', async () => {
  const s = start({ files: BASIC, catalog: 'ok' });
  s.raw('{not json');
  const log = await s.notification('window/logMessage');
  assert.match(log.message, /ignoring malformed message/);
  await initialize(s);
  await s.request('shutdown');
  s.notify('exit');
  assert.equal((await s.next((m) => m.exit !== undefined)).exit, 0);
  assert.ok(!s.inbox.some((m) => m.crash));
  await s.stop();

  const t = start({ files: BASIC, catalog: 'ok' });
  t.notify('exit');
  assert.equal((await t.next((m) => m.exit !== undefined)).exit, 1);
  await t.stop();
});

test('a deeply nested YAML file is a scan error, not a stack overflow in WASM', async () => {
  const files = { ...BASIC, '/ws/basic/compose.yaml': `${'- '.repeat(100_000)}1\n`, '/ws/basic/.devcontainer/devcontainer.json': '['.repeat(100_000) };
  const s = start({ files, catalog: 'ok' });
  await initialize(s);
  await s.notification('eol/inventoryChanged');
  const inv = (await s.request('eol/inventory')).result;
  const err = inv.folders[0].errors.find((e) => e.file === 'compose.yaml');
  assert.ok(err, JSON.stringify(inv.folders[0].errors));
  assert.match(err.message, /recursion limit exceeded/);
  assert.ok(!s.inbox.some((m) => m.crash), 'no trap');
  await s.stop();
});

test('a file the host refuses as too large (EFBIG) is the engine\'s too-large scan error', async () => {
  const { max_file_bytes } = createRequire(import.meta.url)('../../pkg/eol_wasm.js');
  assert.equal(max_file_bytes(), 50 * 1024 * 1024);
  const s = start({ files: { '/ws/basic/.python-version': '3.13\n' }, huge: ['/ws/basic/.nvmrc'], catalog: 'ok' });
  await initialize(s);
  await s.notification('eol/inventoryChanged');
  const inv = (await s.request('eol/inventory')).result;
  assert.deepEqual(inv.folders[0].errors, [{ file: '.nvmrc', message: 'File is too large to scan (over 50 MiB)' }]);
  assert.deepEqual(inv.folders[0].items.map((i) => i.file), ['.python-version']);
  await s.stop();
});
