// The catalog I/O the WASM server needs: its cache directory (globalStorage) and the network
// (system trust store + SSL_CERT_FILE/DIR, proxy env, friendly certificate errors). The cache
// policy itself (TTL, ETag, stale-if-error, offline) lives in Rust (eol_core::catalog_cache).
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { EolHost } from 'eol-wasm';
import { createFetch, describeNetworkError, type FetchLike } from './net/http.js';
import { buildCaBundle } from './net/tls.js';

export interface CatalogIoOptions {
  /** Cache directory (catalog.json + meta.json). */
  cacheDir: string;
  /** Proxy and SSL_CERT_* variables. */
  env: Record<string, string | undefined>;
  /** Replaces the undici fetch (tests). */
  fetch?: FetchLike;
}

export type CatalogIo = Pick<EolHost, 'readCache' | 'writeCache' | 'fetch'>;

/** Write to a unique temp file, then rename over `file`; the temp file never outlives a failure. */
function atomicWrite(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function createCatalogIo(opts: CatalogIoOptions): CatalogIo {
  return {
    readCache: (name) => {
      try {
        return readFileSync(join(opts.cacheDir, name), 'utf8');
      } catch {
        return undefined;
      }
    },
    writeCache: (name, text) => {
      mkdirSync(opts.cacheDir, { recursive: true });
      atomicWrite(join(opts.cacheDir, name), text);
    },
    fetch: async (url, headers) => {
      try {
        // The trust store is read per fetch, so SSL_CERT_FILE edits apply without a restart.
        const fetch = opts.fetch ?? createFetch(buildCaBundle({ env: opts.env }).ca, opts.env);
        const res = await fetch(url, { headers: Object.fromEntries(headers) });
        const etag = res.headers.get('etag');
        return { status: res.status, headers: etag === null ? [] : [['etag', etag]], body: await res.text() };
      } catch (err) {
        throw new Error(describeNetworkError(err));
      }
    },
  };
}
