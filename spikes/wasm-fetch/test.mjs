// THROWAWAY SPIKE (Task 2): drives the wasm server inside a Node worker_threads Worker.
// Run: spikes/wasm-fetch/build.sh && node --test spikes/wasm-fetch/test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

function start(shape) {
  const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { shape } });
  const inbox = [];
  const waiters = [];
  const events = [];
  const push = m => {
    inbox.push(m);
    for (const wt of [...waiters]) if (wt.pred(m)) { waiters.splice(waiters.indexOf(wt), 1); wt.resolve(m); }
  };
  w.on('message', push);
  w.on('error', e => { events.push(['error', String(e)]); push({ type: 'worker-error', error: String(e) }); });
  w.on('exit', code => { events.push(['exit', code]); push({ type: 'exit', code }); });
  let id = 0;
  return {
    inbox, events,
    send(method, params = {}) { const rid = ++id; w.postMessage({ jsonrpc: '2.0', id: rid, method, params }); return rid; },
    next(pred, ms = 3000) {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const wt = { pred, resolve };
        waiters.push(wt);
        setTimeout(() => { waiters.splice(waiters.indexOf(wt), 1); reject(new Error(`timeout; inbox=${JSON.stringify(inbox)}`)); }, ms).unref();
      });
    },
    reply: rid => m => m.type === 'out' && m.msg.id === rid,
    stop: () => w.terminate(),
  };
}

const order = s => s.inbox.filter(m => m.type === 'out' && m.msg.id !== undefined).map(m => m.msg.id);

for (const shape of ['A', 'B']) {
  test(`${shape}: fetch round-trips the host body into the LSP response`, async () => {
    const s = start(shape);
    const r = s.send('spike/fetch', { url: 'mock://h/a' });
    const m = await s.next(s.reply(r));
    assert.deepEqual(m.msg.result, { body: 'body of mock://h/a', cached: false });
    await s.stop();
  });

  test(`${shape}: a second message while a fetch is pending is handled (no deadlock), responses out of order`, async () => {
    const s = start(shape);
    const slow = s.send('spike/fetch', { url: 'mock://h/slow?delay=300' });
    const fast = s.send('spike/fetch', { url: 'mock://h/fast?delay=50' });
    const ping = s.send('spike/ping');
    const p = await s.next(s.reply(ping));
    assert.equal(p.msg.result.inFlight, 2, 'both fetches still pending when ping is answered');
    await s.next(s.reply(slow));
    assert.deepEqual(order(s), [ping, fast, slow]);
    await s.stop();
  });

  test(`${shape}: state written after the await is visible to later messages (cache)`, async () => {
    const s = start(shape);
    await s.next(s.reply(s.send('spike/fetch', { url: 'mock://h/c' })));
    const m = await s.next(s.reply(s.send('spike/fetch', { url: 'mock://h/c' })));
    assert.equal(m.msg.result.cached, true);
    await s.stop();
  });

  test(`${shape}: a rejected host fetch becomes a JSON-RPC error`, async () => {
    const s = start(shape);
    const m = await s.next(s.reply(s.send('spike/fetch', { url: 'fail://h/x' })));
    assert.equal(m.msg.error.code, -32603);
    assert.match(m.msg.error.message, /mock 503/);
    await s.stop();
  });

  test(`${shape}: a panic is reported (message + crash), not silent`, async () => {
    const s = start(shape);
    s.send('spike/panic');
    const note = await s.next(m => m.type === 'out' && m.msg.method === 'spike/panic');
    assert.match(note.msg.params.message, /boom/);
    const crash = await s.next(m => m.type === 'crash');
    assert.equal(crash.where, 'post_message');
    assert.match(crash.error, /RuntimeError: unreachable/);
    // After the trap: is the instance still usable? Recorded in RESULT.md, not asserted.
    const after = s.send('spike/ping');
    const res = await s.next(m => (m.type === 'out' && m.msg.id === after) || (m.type === 'crash' && m !== crash), 1000).catch(e => ({ timeout: true }));
    console.log(`  [${shape}] after-panic ping ->`, JSON.stringify(res));
    await s.stop();
  });
}

test('A: blocking on the JS promise inside one post_message call never resolves', async () => {
  const s = start('A');
  const r = s.send('spike/fetchBlocking', { url: 'mock://h/b?delay=0' });
  const m = await s.next(s.reply(r), 10000);
  assert.equal(m.msg.result.resolved, false, 'the promise can only settle once control returns to the JS event loop');
  // the worker is still alive afterwards
  await s.next(s.reply(s.send('spike/ping')));
  await s.stop();
});

test('A: a panic inside a spawn_local future is reported via the hook and uncaughtException', async () => {
  const s = start('A');
  s.send('spike/panicAfterFetch', { url: 'mock://h/p' });
  const note = await s.next(m => m.type === 'out' && m.msg.method === 'spike/panic');
  assert.match(note.msg.params.message, /boom after fetch/);
  const crash = await s.next(m => m.type === 'crash' || m.type === 'worker-error');
  console.log('  [A] async panic ->', JSON.stringify(crash), 'events:', JSON.stringify(s.events));
  const after = s.send('spike/ping');
  const res = await s.next(m => m.type === 'out' && m.msg.id === after, 1000).catch(() => ({ timeout: true }));
  console.log('  [A] after-async-panic ping ->', JSON.stringify(res));
  await s.stop();
});
