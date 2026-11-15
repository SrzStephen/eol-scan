// The endoflife.date catalog for the WASM server: the TS cache (TTL, ETag, stale-if-error,
// offline) and network stack (system trust store + SSL_CERT_FILE/DIR, proxy env, friendly
// certificate errors) the TS language server used, run inside the worker.
// TODO(Task 14): relocate these core modules when packages/core is deleted.
import type { CatalogRequest, CatalogResult } from 'eol-wasm';
import { loadCatalog } from '../../core/src/net/cache.js';
import { createFetch, type FetchLike } from '../../core/src/net/http.js';
import { buildCaBundle } from '../../core/src/net/tls.js';

export interface CatalogLoaderOptions {
  /** Cache directory (catalog.json + meta.json). */
  cacheDir: string;
  /** Proxy and SSL_CERT_* variables. */
  env: Record<string, string | undefined>;
  now?: () => Date;
  /** Replaces the undici fetch (tests). */
  fetch?: FetchLike;
}

/** `EolHost.loadCatalog`: rejects with the user-facing reason when no catalog is available. */
export function createCatalogLoader(opts: CatalogLoaderOptions): (req: CatalogRequest) => Promise<CatalogResult> {
  return async (req) => {
    // As the TS server did on every load: the trust store is read (and SSL_CERT_FILE errors
    // surface) even when offline.
    const fetch = opts.fetch ?? createFetch(buildCaBundle({ env: opts.env }).ca, opts.env);
    const loaded = await loadCatalog({
      dir: opts.cacheDir,
      ttlHours: req.ttlHours,
      apiBaseUrl: req.apiBaseUrl,
      fetch,
      now: opts.now ?? (() => new Date()),
      ...(req.offline ? { offline: true } : {}),
      ...(req.refresh ? { refresh: true } : {}),
    });
    return {
      raw: JSON.stringify(loaded.raw),
      fetchedAt: loaded.fetchedAt,
      stale: loaded.stale,
      ...(loaded.warning !== undefined ? { warning: loaded.warning } : {}),
    };
  };
}
