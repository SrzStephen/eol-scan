// THROWAWAY SPIKE (Task 2): worker shim hosting the wasm server. workerData.shape: 'A' | 'B'.
// Parent -> worker: JSON-RPC objects. Worker -> parent: {type:'out', msg} | {type:'crash', where, error}.
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Server, EffectServer } = require('./target/pkg/spike_wasm_fetch.js');

/** Mock network: `?delay=ms`, `fail://` rejects. No real I/O. */
async function mockFetch(url) {
  const delay = Number(new URL(url).searchParams.get('delay') ?? 20);
  await new Promise(r => setTimeout(r, delay));
  if (url.startsWith('fail:')) throw new Error('mock 503');
  return `body of ${url}`;
}

const post = json => parentPort.postMessage({ type: 'out', msg: JSON.parse(json) });
const crash = (where, e) => parentPort.postMessage({ type: 'crash', where, error: `${e?.name}: ${e?.message ?? e}` });
// A panic inside a spawn_local future traps in a microtask, outside any post_message call.
process.on('uncaughtException', e => crash('uncaughtException', e));

if (workerData.shape === 'A') {
  globalThis.host_fetch = url => mockFetch(url); // the wasm `extern "C" fn host_fetch` import
  const server = new Server(post);
  parentPort.on('message', m => {
    try { server.post_message(JSON.stringify(m)); } catch (e) { crash('post_message', e); }
  });
} else {
  const server = new EffectServer(post);
  const guard = (where, f) => { try { run(f()); } catch (e) { crash(where, e); } };
  const run = outs => {
    for (const o of JSON.parse(outs)) {
      if (o.send) post(JSON.stringify(o.send));
      else if (o.effect === 'fetch') {
        mockFetch(o.url).then(
          body => guard('resume', () => server.resume(o.token, true, body)),
          err => guard('resume', () => server.resume(o.token, false, err.message)));
      }
    }
  };
  parentPort.on('message', m => guard('post_message', () => server.post_message(JSON.stringify(m))));
}
