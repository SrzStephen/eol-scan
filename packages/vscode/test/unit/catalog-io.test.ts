import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogIo } from '../../src/catalog-io.js';

const URL = 'https://endoflife.date/api/v1/products/full';

describe('createCatalogIo', () => {
  it('reads missing cache files as undefined and writes them atomically, creating the directory', () => {
    const cacheDir = join(mkdtempSync(join(tmpdir(), 'eol-cat-')), 'nested');
    const io = createCatalogIo({ cacheDir, env: {}, fetch: vi.fn() });
    expect(io.readCache('meta.json')).toBeUndefined();
    io.writeCache('meta.json', '{"a":1}');
    expect(io.readCache('meta.json')).toBe('{"a":1}');
    expect(readFileSync(join(cacheDir, 'meta.json'), 'utf8')).toBe('{"a":1}');
    expect(readdirSync(cacheDir)).toEqual(['meta.json']);
  });

  it('fetch passes the headers and returns status, ETag and body', async () => {
    const fetch = vi.fn(async () => ({ status: 200, headers: { get: (h: string) => (h === 'etag' ? '"e2"' : null) }, text: async () => '{}' }));
    const io = createCatalogIo({ cacheDir: tmpdir(), env: {}, fetch });
    const res = await io.fetch(URL, [['If-None-Match', '"e1"']]);
    expect(fetch).toHaveBeenCalledWith(URL, { headers: { 'If-None-Match': '"e1"' } });
    expect(res).toEqual({ status: 200, headers: [['etag', '"e2"']], body: '{}' });
  });

  it('a failed fetch rejects with the friendly certificate message', async () => {
    const fetch = vi.fn(async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }); });
    const io = createCatalogIo({ cacheDir: tmpdir(), env: {}, fetch });
    await expect(io.fetch(URL, [])).rejects.toThrow(/^SELF_SIGNED_CERT_IN_CHAIN: the server certificate is not trusted/);
  });

  it('a bad SSL_CERT_FILE rejects the fetch', async () => {
    const io = createCatalogIo({ cacheDir: tmpdir(), env: { SSL_CERT_FILE: '/nonexistent/ca.pem' } });
    await expect(io.fetch(URL, [])).rejects.toThrow('SSL_CERT_FILE /nonexistent/ca.pem could not be read or contains no PEM certificates.');
  });
});
