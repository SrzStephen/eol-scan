// worker_threads entry (dist/wasm-worker.cjs): hosts the WASM language server.
// Extension -> worker: JSON-RPC messages as JSON strings. Worker -> extension: the same, plus an
// `eol/fatal` notification when the server dies (see worker-transport.ts).
// workerData: { cacheDir: string } (the catalog cache directory).
import { parentPort, workerData } from 'node:worker_threads';
import { max_file_bytes, Server } from 'eol-wasm';
import { createCatalogLoader } from './catalog-loader.js';
import { createNodeHost } from './wasm-host.js';
import { FATAL_NOTIFICATION } from './fatal.js';

const port = parentPort;
if (!port) throw new Error('wasm-worker must run in a worker thread');
const { cacheDir } = workerData as { cacheDir: string };

let dead = false;
/** A trap (panic, stack overflow) or uncaught exception: the instance is unusable from here on. */
function fatal(e: unknown): void {
  if (dead) return;
  dead = true;
  const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  port!.postMessage(JSON.stringify({ jsonrpc: '2.0', method: FATAL_NOTIFICATION, params: { message } }));
}
// A panic inside an async task traps in a microtask, outside any post_message call.
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

const server = new Server(
  createNodeHost(createCatalogLoader({ cacheDir, env: process.env }), max_file_bytes()),
  (json) => port.postMessage(json),
);

port.on('message', (data: string) => {
  if (dead) return;
  try {
    const code = server.post_message(data);
    if (code !== undefined) process.exit(code);
  } catch (e) {
    fatal(e);
  }
});
