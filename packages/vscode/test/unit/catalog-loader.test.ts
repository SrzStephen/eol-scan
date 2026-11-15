import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogLoader } from '../../src/catalog-loader.js';

const API = 'https://endoflife.date/api/v1';
const catalog = readFileSync(new URL('../../../../fixtures/catalog.json', import.meta.url), 'utf8');
const NOW = new Date('2026-10-19T12:00:00Z');
const req = (over: Partial<{ ttlHours: number; offline: boolean; refresh: boolean }> = {}) =>
  ({ ttlHours: 48, apiBaseUrl: API, offline: false, refresh: false, ...over });

function seeded(fetchedAt: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'eol-cat-'));
  writeFileSync(join(dir, 'catalog.json'), catalog);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ etag: '"e1"', fetchedAt, schemaVersion: '1.2.1', apiBaseUrl: API }));
  return dir;
}

const failingFetch = vi.fn(async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }); });

describe('createCatalogLoader', () => {
  it('serves a fresh cache without fetching, as raw JSON text', async () => {
    const fetch = vi.fn();
    const load = createCatalogLoader({ cacheDir: seeded('2026-10-19T00:00:00.000Z'), env: {}, now: () => NOW, fetch });
    const got = await load(req());
    expect(fetch).not.toHaveBeenCalled();
    expect(got.stale).toBe(false);
    expect(got.fetchedAt).toBe('2026-10-19T00:00:00.000Z');
    expect(JSON.parse(got.raw)).toEqual(JSON.parse(catalog));
    expect('warning' in got).toBe(false);
  });

  it('refreshes an expired cache and falls back to it, stale, with a friendly certificate message', async () => {
    const load = createCatalogLoader({ cacheDir: seeded('2026-10-01T00:00:00.000Z'), env: {}, now: () => NOW, fetch: failingFetch });
    const got = await load(req());
    expect(failingFetch).toHaveBeenCalledWith(`${API}/products/full`, { headers: { 'If-None-Match': '"e1"' } });
    expect(got.stale).toBe(true);
    expect(got.warning).toMatch(/^endoflife\.date data is 18 days old \(refresh failed: SELF_SIGNED_CERT_IN_CHAIN: the server certificate is not trusted/);
  });

  it('offline: a stale cache is served without fetching; no cache is a user-facing error', async () => {
    const fetch = vi.fn();
    const stale = await createCatalogLoader({ cacheDir: seeded('2026-10-01T00:00:00.000Z'), env: {}, now: () => NOW, fetch })(req({ offline: true }));
    expect(stale).toMatchObject({ stale: true, warning: 'endoflife.date data is 18 days old (offline mode)' });
    const empty = createCatalogLoader({ cacheDir: mkdtempSync(join(tmpdir(), 'eol-cat-')), env: {}, now: () => NOW, fetch });
    await expect(empty(req({ offline: true }))).rejects.toThrow('No cached endoflife.date data is available and offline mode is on.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refresh forces a fetch and writes the cache', async () => {
    const dir = seeded('2026-10-19T00:00:00.000Z');
    const fetch = vi.fn(async () => ({ status: 200, headers: { get: (h: string) => (h === 'etag' ? '"e2"' : null) }, text: async () => catalog }));
    const got = await createCatalogLoader({ cacheDir: dir, env: {}, now: () => NOW, fetch })(req({ refresh: true }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(got).toMatchObject({ stale: false, fetchedAt: NOW.toISOString() });
    expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')).etag).toBe('"e2"');
  });

  it('a bad SSL_CERT_FILE is a catalog error, as in the TS server', async () => {
    const load = createCatalogLoader({ cacheDir: seeded('2026-10-19T00:00:00.000Z'), env: { SSL_CERT_FILE: '/nonexistent/ca.pem' }, now: () => NOW });
    await expect(load(req())).rejects.toThrow('SSL_CERT_FILE /nonexistent/ca.pem could not be read or contains no PEM certificates.');
  });
});
