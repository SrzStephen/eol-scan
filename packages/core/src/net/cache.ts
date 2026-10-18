import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { RawCatalogFile } from '../types.js';
import { describeNetworkError, type FetchLike } from './http.js';

export interface CatalogLoad { raw: RawCatalogFile; fetchedAt: string; stale: boolean; warning?: string }
export class CatalogUnavailableError extends Error {}
export interface LoadCatalogOptions {
  dir: string; ttlHours: number; apiBaseUrl: string; fetch: FetchLike; now: () => Date;
  offline?: boolean; refresh?: boolean;
}

interface Meta { etag: string | null; fetchedAt: string; schemaVersion: string; apiBaseUrl: string }

const KNOWN_SCHEMA_MAJOR = '1';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function defaultCacheDir(env: Record<string, string | undefined>, platform: NodeJS.Platform, home: string): string {
  const override = env['EOL_SCAN_CACHE_DIR'];
  if (override) return override;
  if (platform === 'win32') {
    const base = env['LOCALAPPDATA'] || `${home}\\AppData\\Local`;
    return `${base}\\eol-scan`;
  }
  if (platform === 'darwin') return `${home}/Library/Caches/eol-scan`;
  const xdg = env['XDG_CACHE_HOME'];
  return xdg ? `${xdg}/eol-scan` : `${home}/.cache/eol-scan`;
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function readCache(dir: string, apiBaseUrl: string): Promise<{ raw: RawCatalogFile; meta: Meta } | undefined> {
  try {
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Meta;
    if (meta.apiBaseUrl !== apiBaseUrl || Number.isNaN(Date.parse(meta.fetchedAt))) return undefined;
    const raw = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8')) as RawCatalogFile;
    if (!raw || !Array.isArray(raw.result)) return undefined;
    return { raw, meta };
  } catch {
    return undefined;
  }
}

function schemaWarning(raw: RawCatalogFile): string | undefined {
  const major = String(raw.schema_version).split('.')[0];
  return major === KNOWN_SCHEMA_MAJOR ? undefined : `Unexpected endoflife.date schema version ${raw.schema_version}; results may be incomplete.`;
}

export async function loadCatalog(opts: LoadCatalogOptions): Promise<CatalogLoad> {
  const { dir, apiBaseUrl } = opts;
  const cached = await readCache(dir, apiBaseUrl);
  const now = opts.now();

  const result = (raw: RawCatalogFile, fetchedAt: string, stale: boolean, staleWarning?: string): CatalogLoad => {
    const parts = [staleWarning, schemaWarning(raw)].filter((x): x is string => !!x);
    return { raw, fetchedAt, stale, ...(parts.length ? { warning: parts.join(' ') } : {}) };
  };
  const staleResult = (c: { raw: RawCatalogFile; meta: Meta }, reason: string): CatalogLoad => {
    const days = Math.max(0, Math.floor((now.getTime() - Date.parse(c.meta.fetchedAt)) / DAY_MS));
    return result(c.raw, c.meta.fetchedAt, true,
      `endoflife.date data is ${days} day${days === 1 ? '' : 's'} old (${reason})`);
  };

  const age = cached ? now.getTime() - Date.parse(cached.meta.fetchedAt) : Infinity;
  const fresh = cached !== undefined && age >= 0 && age < opts.ttlHours * HOUR_MS;

  if (opts.offline) {
    if (!cached) throw new CatalogUnavailableError('No cached endoflife.date data is available and offline mode is on.');
    return fresh ? result(cached.raw, cached.meta.fetchedAt, false) : staleResult(cached, 'offline mode');
  }
  if (cached && fresh && !opts.refresh) return result(cached.raw, cached.meta.fetchedAt, false);

  const headers: Record<string, string> = {};
  if (cached?.meta.etag) headers['If-None-Match'] = cached.meta.etag;

  let failure: string;
  try {
    const res = await opts.fetch(`${apiBaseUrl}/products/full`, { headers });
    if (res.status === 304 && cached) {
      const fetchedAt = now.toISOString();
      try {
        await mkdir(dir, { recursive: true });
        await atomicWrite(join(dir, 'meta.json'), JSON.stringify({ ...cached.meta, fetchedAt }));
      } catch {
        // Cache is best-effort.
      }
      return result(cached.raw, fetchedAt, false);
    }
    if (res.status === 200) {
      const raw = JSON.parse(await res.text()) as RawCatalogFile;
      if (!raw || !Array.isArray(raw.result)) throw new Error('unexpected response shape');
      const fetchedAt = now.toISOString();
      const meta: Meta = { etag: res.headers.get('etag'), fetchedAt, schemaVersion: String(raw.schema_version), apiBaseUrl };
      try {
        await mkdir(dir, { recursive: true });
        await atomicWrite(join(dir, 'catalog.json'), JSON.stringify(raw));
        await atomicWrite(join(dir, 'meta.json'), JSON.stringify(meta));
      } catch {
        // Cache is best-effort; the freshly fetched data is still usable.
      }
      return result(raw, fetchedAt, false);
    }
    failure = `HTTP ${res.status}`;
  } catch (err) {
    failure = describeNetworkError(err);
  }
  if (cached) return staleResult(cached, `refresh failed: ${failure}`);
  throw new CatalogUnavailableError(`Could not load endoflife.date data: ${failure}`);
}
