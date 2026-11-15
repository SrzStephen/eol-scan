import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalog, defaultCacheDir, CatalogUnavailableError, type LoadCatalogOptions } from '../../../src/net/cache.js';
import type { FetchLike } from '../../../src/net/http.js';
import type { RawCatalogFile } from '../../../src/types.js';

const BASE = 'https://endoflife.date/api/v1';
const mkRaw = (v = '1.2.1') => ({ schema_version: v, generated_at: '2026-01-01T00:00:00Z', result: [] }) as unknown as RawCatalogFile;
const RAW = mkRaw();
const t0 = new Date('2026-01-01T00:00:00Z');
const addH = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);
const addDays = (d: Date, n: number) => addH(d, n * 24);

let dir: string;
let calls: { url: string; headers: Record<string, string> }[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'eolcache-')); calls = []; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function fake(status: number, body: RawCatalogFile, headers: Record<string, string> = {}): FetchLike {
  return async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(body) };
  };
}
const failing = (): FetchLike => async (url, init) => { calls.push({ url, headers: init.headers }); throw new Error('boom'); };
const opts = (o: Partial<LoadCatalogOptions> = {}): LoadCatalogOptions =>
  ({ dir, ttlHours: 48, apiBaseUrl: BASE, fetch: fake(200, RAW, { etag: '"e1"' }), now: () => t0, ...o });

describe('loadCatalog', () => {
  it('first load fetches and writes catalog.json + meta.json', async () => {
    const r = await loadCatalog(opts());
    expect(r.stale).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))).toMatchObject({ etag: '"e1"', apiBaseUrl: BASE, schemaVersion: '1.2.1' });
    expect(calls[0]!.url).toBe(`${BASE}/products/full`);
  });
  it('within TTL does not hit the network', async () => {
    await loadCatalog(opts());
    const r = await loadCatalog(opts({ now: () => addH(t0, 47) }));
    expect(calls.length).toBe(1);
    expect(r.stale).toBe(false);
  });
  it('after TTL sends If-None-Match and 304 refreshes fetchedAt', async () => {
    await loadCatalog(opts());
    const t1 = addH(t0, 49);
    const r = await loadCatalog(opts({ now: () => t1, fetch: fake(304, RAW) }));
    expect(calls[1]!.headers['If-None-Match']).toBe('"e1"');
    expect(r.fetchedAt).toBe(t1.toISOString());
    expect(r.raw).toEqual(RAW);
    expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')).fetchedAt).toBe(t1.toISOString());
  });
  it('refresh: true bypasses TTL', async () => {
    await loadCatalog(opts());
    await loadCatalog(opts({ refresh: true }));
    expect(calls.length).toBe(2);
  });
  it('stale-if-error', async () => {
    await loadCatalog(opts());
    const r = await loadCatalog(opts({ fetch: failing(), now: () => addDays(t0, 5) }));
    expect(r.stale).toBe(true);
    expect(r.warning).toMatch(/^endoflife\.date data is 5 days old \(refresh failed: /);
  });
  it('non-200 status with cache is stale-if-error', async () => {
    await loadCatalog(opts());
    const r = await loadCatalog(opts({ fetch: fake(503, RAW), now: () => addDays(t0, 3) }));
    expect(r.warning).toContain('refresh failed: HTTP 503');
  });
  it('no cache and network failure throws CatalogUnavailableError', async () => {
    await expect(loadCatalog(opts({ fetch: failing() }))).rejects.toBeInstanceOf(CatalogUnavailableError);
    await expect(loadCatalog(opts({ fetch: fake(500, RAW) }))).rejects.toBeInstanceOf(CatalogUnavailableError);
  });
  it('offline never fetches; offline with no cache throws', async () => {
    await expect(loadCatalog(opts({ offline: true }))).rejects.toBeInstanceOf(CatalogUnavailableError);
    expect(calls.length).toBe(0);
    await loadCatalog(opts());
    const r = await loadCatalog(opts({ offline: true, now: () => addDays(t0, 5) }));
    expect(calls.length).toBe(1);
    expect(r.stale).toBe(true);
  });
  it('different apiBaseUrl invalidates cache', async () => {
    await loadCatalog(opts());
    await loadCatalog(opts({ apiBaseUrl: 'https://mirror.example/api/v1' }));
    expect(calls.length).toBe(2);
    expect(calls[1]!.url).toBe('https://mirror.example/api/v1/products/full');
    expect(calls[1]!.headers['If-None-Match']).toBeUndefined();
  });
  it('unknown schema major warns but loads', async () => {
    const r = await loadCatalog(opts({ fetch: fake(200, mkRaw('2.0.0')) }));
    expect(r.warning).toBe('Unexpected endoflife.date schema version 2.0.0; results may be incomplete.');
  });
  it('writes atomically', async () => {
    await Promise.all([loadCatalog(opts({ refresh: true })), loadCatalog(opts({ refresh: true }))]);
    expect(() => JSON.parse(readFileSync(join(dir, 'catalog.json'), 'utf8'))).not.toThrow();
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('defaultCacheDir', () => {
  it.each([
    [{ EOL_SCAN_CACHE_DIR: '/x' }, 'linux', '/x'], [{ XDG_CACHE_HOME: '/xdg' }, 'linux', '/xdg/eol-scan'], [{}, 'linux', '/h/.cache/eol-scan'],
    [{}, 'darwin', '/h/Library/Caches/eol-scan'], [{ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\L\\eol-scan'],
  ])('%o %s', (env, plat, out) => expect(defaultCacheDir(env, plat as NodeJS.Platform, '/h')).toBe(out));
});
