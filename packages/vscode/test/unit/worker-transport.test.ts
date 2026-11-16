import { EventEmitter } from 'node:events';
import { createMessageConnection, type MessageConnection } from 'vscode-jsonrpc/node';
import { describe, expect, it, vi } from 'vitest';
import { createWorkerTransports, FATAL_NOTIFICATION, type WorkerLike } from '../../src/worker-transport.js';

/** A stand-in for a worker_threads Worker running the WASM server. */
class FakeWorker extends EventEmitter implements WorkerLike {
  posted: unknown[] = [];
  terminated = 0;
  postMessage(m: unknown): void { this.posted.push(m); }
  terminate(): Promise<number> {
    this.terminated++;
    queueMicrotask(() => this.emit('exit', 1));
    return Promise.resolve(1);
  }
  /** The worker posting a JSON-RPC message (as a JSON string, like wasm-worker.ts). */
  send(msg: object): void { this.emit('message', JSON.stringify(msg)); }
  lastPosted(): { id?: number; method?: string; params?: unknown } {
    return JSON.parse(this.posted.at(-1) as string);
  }
}

/** Wires transports into a jsonrpc connection the way LanguageClient does (dispose on close). */
function connect(worker: FakeWorker, onFatal = vi.fn()) {
  const t = createWorkerTransports(worker, { onFatal });
  const conn: MessageConnection = createMessageConnection(t.reader, t.writer);
  const closed = vi.fn(() => conn.dispose());
  const errors = vi.fn();
  conn.onClose(closed);
  t.reader.onError(errors);
  conn.listen();
  return { t, conn, closed, errors, onFatal };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('createWorkerTransports', () => {
  it('round-trips requests, responses and notifications', async () => {
    const w = new FakeWorker();
    const { conn } = connect(w);
    const pending = conn.sendRequest<{ ok: boolean }>('eol/inventory');
    await tick();
    const sent = w.lastPosted();
    expect(sent).toMatchObject({ jsonrpc: '2.0', method: 'eol/inventory' });
    w.send({ jsonrpc: '2.0', id: sent.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });

    const seen = vi.fn();
    conn.onNotification('eol/inventoryChanged', seen);
    w.send({ jsonrpc: '2.0', method: 'eol/inventoryChanged' });
    await tick();
    expect(seen).toHaveBeenCalledTimes(1);

    await conn.sendNotification('workspace/didChangeConfiguration', { settings: {} });
    expect(w.lastPosted()).toMatchObject({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
  });

  it('buffers messages that arrive before the reader listens', async () => {
    const w = new FakeWorker();
    const t = createWorkerTransports(w);
    w.send({ jsonrpc: '2.0', method: 'early' });
    const got: unknown[] = [];
    t.reader.listen((m) => got.push(m));
    expect(got).toEqual([{ jsonrpc: '2.0', method: 'early' }]);
  });

  it('a worker exit closes the transport (LanguageClient restarts) and rejects pending requests', async () => {
    const w = new FakeWorker();
    const { conn, closed } = connect(w);
    const pending = conn.sendRequest('eol/inventory');
    await tick();
    w.emit('exit', 1);
    await expect(pending).rejects.toThrow(/disposed|closed/i);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('a worker error reports the error, closes the transport and rejects pending requests', async () => {
    const w = new FakeWorker();
    const { conn, closed, errors } = connect(w);
    const pending = conn.sendRequest('eol/inventory');
    await tick();
    w.emit('error', new Error('RuntimeError: unreachable'));
    await expect(pending).rejects.toThrow();
    expect(errors).toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(w.terminated).toBe(1);
  });

  it('writes after the worker died fail instead of disappearing', async () => {
    const w = new FakeWorker();
    const t = createWorkerTransports(w);
    w.emit('exit', 0);
    await expect(t.writer.write({ jsonrpc: '2.0', method: 'x' } as never)).rejects.toThrow(/not running/);
    expect(w.posted).toEqual([]);
  });

  it('eol/fatal surfaces an error notification once and terminates the worker so the client restarts it', async () => {
    const w = new FakeWorker();
    const { conn, closed, onFatal } = connect(w);
    const pending = conn.sendRequest('eol/inventory');
    const seen = vi.fn();
    conn.onNotification(FATAL_NOTIFICATION, seen);
    await tick();
    w.send({ jsonrpc: '2.0', method: FATAL_NOTIFICATION, params: { message: 'panicked at src/x.rs:1:1:\nboom' } });
    w.send({ jsonrpc: '2.0', method: FATAL_NOTIFICATION, params: { message: 'RuntimeError: unreachable' } });
    await expect(pending).rejects.toThrow();
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal).toHaveBeenCalledWith('panicked at src/x.rs:1:1:\nboom');
    expect(w.terminated).toBe(1);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(seen).not.toHaveBeenCalled();
  });

  it('disposing the writer terminates a still-running worker', () => {
    const w = new FakeWorker();
    const t = createWorkerTransports(w);
    t.writer.dispose();
    expect(w.terminated).toBe(1);
  });
});
