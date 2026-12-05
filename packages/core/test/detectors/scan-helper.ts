import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, type Catalog } from '../../src/catalog.js';
import { DEFAULT_CONFIG, type Config } from '../../src/config/defaults.js';
import { scan } from '../../src/engine/scan.js';
import type { RawCatalogFile } from '../../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
export const catalog: Catalog = buildCatalog(JSON.parse(readFileSync(resolve(here, '../fixtures/catalog.json'), 'utf8')) as RawCatalogFile);

/** Writes `files` into a temp root and scans it with every detector against the fixture catalog. */
export async function scanFiles(files: Record<string, string>, config: Partial<Config> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eol-ai-'));
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  return scan({ root, config: { ...DEFAULT_CONFIG, ...config }, catalog, today: '2026-11-17' });
}

/** Text covered by a single-line range. */
export const slice = (text: string, r: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
  text.split('\n')[r.start.line]!.slice(r.start.character, r.end.character);
