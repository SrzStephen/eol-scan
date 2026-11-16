// Types for the wasm-bindgen glue (crates/eol-wasm/pkg/eol_wasm.js, aliased as `eol-wasm` by
// build.mjs). Mirrors the generated eol_wasm.d.ts so the extension typechecks without a WASM build.
declare module 'eol-wasm' {
  /** I/O the server needs. Sync methods throw an Error whose message is Node's (`ENOENT: …`). */
  export interface EolHost {
    /** Throws `EFBIG: file too large, open '<path>'`, unread, for a file over `max_file_bytes()`. */
    readFile(path: string): string;
    /** Entries of a directory: a kind letter (`f` file, `d` directory, `l` symlink to a directory) + name. */
    readDir(path: string): string[];
    realPath(path: string): string;
    writeFile(path: string, text: string): void;
    now(): number;
    /** Local calendar date, `YYYY-MM-DD`. */
    today(): string;
    /** A file of the catalog cache directory (`catalog.json`, `meta.json`); `undefined` when missing or unreadable. */
    readCache(name: string): string | undefined;
    /** Replace a file of the catalog cache directory, creating the directory. Best-effort: may throw. */
    writeCache(name: string, text: string): void;
    /** HTTP GET. Resolves for any status; rejects with a user-facing message when there is no response. */
    fetch(url: string, headers: [string, string][]): Promise<FetchResult>;
    sleep(ms: number): Promise<void>;
  }
  export interface FetchResult { status: number; headers: [string, string][]; body: string }

  /** The engine's per-file size cap in bytes (`MAX_FILE_BYTES`). */
  export function max_file_bytes(): number;

  export class Server {
    constructor(host: EolHost, on_message: (json: string) => void);
    /** `undefined` to keep going, or the exit code once the client sent `exit`. */
    post_message(json: string): number | undefined;
    debug_panic(message: string): void;
    free(): void;
  }
}
