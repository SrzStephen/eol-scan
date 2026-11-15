// Worker hosting the real eol-wasm module (crates/eol-wasm/pkg, built by
// packages/vscode/scripts/build-wasm.mjs) behind an in-memory mock host. No disk or network I/O
// besides loading the module.
//
// workerData: { files: {path: text}, unreadable: [path], huge: [path], catalog: 'ok' | 'stale' | 'fail', today }
// Parent -> worker: {lsp: <JSON-RPC object>} | {panic: message}
// Worker -> parent: {out: <JSON-RPC object>} | {crash, where} | {exit: code} | {wrote: [path, text]}
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const { Server } = require('../../pkg/eol_wasm.js');
const catalogText = readFileSync(new URL('../../../../fixtures/catalog.json', import.meta.url), 'utf8');

const files = new Map(Object.entries(workerData.files ?? {}));
const unreadable = new Set(workerData.unreadable ?? []);
// Files over the engine's size cap: refused unread, as wasm-host.ts readTextFile does.
const huge = new Set(workerData.huge ?? []);
const isDir = (p) => [...files.keys()].some((f) => f.startsWith(`${p.replace(/\/$/, '')}/`));
const nodeError = (code, desc, syscall, p) => new Error(syscall === 'read' ? `${code}: ${desc}, read` : `${code}: ${desc}, ${syscall} '${p}'`);

const host = {
  readFile(p) {
    if (unreadable.has(p)) throw nodeError('EACCES', 'permission denied', 'open', p);
    if (huge.has(p)) throw new Error(`EFBIG: file too large, open '${p}'`);
    if (files.has(p)) return files.get(p);
    if (isDir(p)) throw nodeError('EISDIR', 'illegal operation on a directory', 'read', p);
    throw nodeError('ENOENT', 'no such file or directory', 'open', p);
  },
  readDir(dir) {
    const prefix = `${dir.replace(/\/$/, '')}/`;
    const names = new Map();
    for (const f of [...files.keys(), ...unreadable, ...huge]) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      const slash = rest.indexOf('/');
      names.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'f' : 'd');
    }
    if (names.size === 0) throw nodeError('ENOENT', 'no such file or directory', 'scandir', dir);
    return [...names].map(([n, k]) => k + n);
  },
  realPath: (p) => p,
  writeFile(p, text) {
    files.set(p, text);
    parentPort.postMessage({ wrote: [p, text] });
  },
  now: () => Date.parse('2026-10-19T12:00:00Z'),
  today: () => workerData.today ?? '2026-10-19',
  async loadCatalog(req) {
    parentPort.postMessage({ catalogRequest: req });
    await new Promise((r) => setTimeout(r, 5));
    if (workerData.catalog === 'fail') throw new Error('No cached endoflife.date data is available and offline mode is on.');
    if (workerData.catalog === 'stale') {
      return { raw: catalogText, fetchedAt: '2026-01-01T00:00:00.000Z', stale: true, warning: 'endoflife.date data is 291 days old (refresh failed: getaddrinfo ENOTFOUND endoflife.date)' };
    }
    return { raw: catalogText, fetchedAt: '2026-10-19T00:00:00.000Z', stale: false };
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const crash = (where, e) => parentPort.postMessage({ crash: `${e?.name}: ${e?.message ?? e}`, where });
process.on('uncaughtException', (e) => crash('uncaughtException', e));

const server = new Server(host, (json) => parentPort.postMessage({ out: JSON.parse(json) }));
parentPort.on('message', (m) => {
  try {
    if (m.panic !== undefined) server.debug_panic(m.panic);
    else if (m.raw !== undefined) server.post_message(m.raw);
    else {
      const code = server.post_message(JSON.stringify(m.lsp));
      if (code !== undefined) parentPort.postMessage({ exit: code });
    }
  } catch (e) {
    crash('post_message', e);
  }
});
