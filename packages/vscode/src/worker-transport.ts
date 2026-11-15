// JSON-RPC transport between the LanguageClient and the WASM language server running in a
// worker_threads Worker (src/wasm-worker.ts). Messages cross as JSON strings in both directions.
//
// Crash handling: a worker `error`, a worker `exit`, or an `eol/fatal` notification (posted by the
// Rust panic hook or the worker's uncaught-exception handler) closes the reader. LanguageClient
// then rejects pending requests and restarts the server through its error handler, which calls
// the ServerOptions function again for a fresh worker. `eol/fatal` also terminates the worker
// (a trapped WASM instance is unusable) and is reported once through `onFatal`.
import type { MessageTransports } from 'vscode-languageclient/node';
import { AbstractMessageReader, AbstractMessageWriter, Disposable, type DataCallback, type Message } from 'vscode-jsonrpc/node';
import { FATAL_NOTIFICATION } from './fatal.js';

export { FATAL_NOTIFICATION };

/** The parts of `worker_threads.Worker` the transport uses. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

export interface WorkerTransportOptions {
  /** The server crashed; `message` is the panic or exception text. Called at most once. */
  onFatal?(message: string): void;
}

class WorkerReader extends AbstractMessageReader {
  private callback: DataCallback | undefined;
  private readonly buffer: Message[] = [];

  listen(callback: DataCallback): Disposable {
    this.callback = callback;
    for (const m of this.buffer.splice(0)) callback(m);
    return Disposable.create(() => { this.callback = undefined; });
  }

  deliver(message: Message): void {
    if (this.callback) this.callback(message);
    else this.buffer.push(message);
  }

  error(e: unknown): void { this.fireError(e); }
  close(): void { this.fireClose(); }
}

class WorkerWriter extends AbstractMessageWriter {
  constructor(private readonly worker: WorkerLike, private readonly alive: () => boolean, private readonly kill: () => void) {
    super();
  }

  write(message: Message): Promise<void> {
    if (!this.alive()) return Promise.reject(new Error('eol-scan language server worker is not running'));
    try {
      this.worker.postMessage(JSON.stringify(message));
      return Promise.resolve();
    } catch (e) {
      this.fireError(e, message);
      return Promise.reject(e);
    }
  }

  end(): void {}

  override dispose(): void {
    super.dispose();
    this.kill();
  }

  closed(): void { this.fireClose(); }
}

function parse(data: unknown): Message | undefined {
  try {
    return (typeof data === 'string' ? JSON.parse(data) : data) as Message;
  } catch {
    return undefined;
  }
}

export function createWorkerTransports(worker: WorkerLike, options: WorkerTransportOptions = {}): MessageTransports {
  let running = true;
  let fatal = false;
  const kill = (): void => {
    if (running) void worker.terminate();
  };
  const reader = new WorkerReader();
  const writer = new WorkerWriter(worker, () => running, kill);
  const close = (): void => {
    if (!running) return;
    running = false;
    reader.close();
    writer.closed();
  };

  worker.on('message', (data) => {
    const msg = parse(data);
    if (!msg) return;
    if ((msg as { method?: string }).method === FATAL_NOTIFICATION) {
      if (fatal) return;
      fatal = true;
      const params = (msg as { params?: { message?: unknown } }).params;
      options.onFatal?.(String(params?.message ?? 'unknown error'));
      kill();
      return;
    }
    if (running) reader.deliver(msg);
  });
  worker.on('error', (e) => {
    reader.error(e);
    kill();
    close();
  });
  worker.on('exit', () => close());

  return { reader, writer };
}
