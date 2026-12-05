import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CatalogLoad, InventoryItem, RawCatalogFile, ScanResult, loadCatalog } from '@eol-scan/core';
import { runCli, type CliIo } from '../src/run.js';

const FIXTURES = fileURLToPath(new URL('../../core/test/fixtures/', import.meta.url));

export const fixtureCatalog = JSON.parse(readFileSync(resolve(FIXTURES, 'catalog.json'), 'utf8')) as RawCatalogFile;

export function repo(name: string): string {
  return resolve(FIXTURES, 'repos', name);
}

let stdout = '';
let stderr = '';
export const out = (): string => stdout;
export const err = (): string => stderr;

export interface CliOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  isTTY?: boolean;
  stderrIsTTY?: boolean;
  loadCatalog?: typeof loadCatalog;
  stdin?: string;
}

export async function cli(argv: string[], opts: CliOptions = {}): Promise<number> {
  stdout = '';
  stderr = '';
  const io: CliIo = {
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
    isTTY: opts.isTTY ?? false,
    ...(opts.stderrIsTTY !== undefined ? { stderrIsTTY: opts.stderrIsTTY } : {}),
    env: opts.env ?? {},
    cwd: opts.cwd ?? process.cwd(),
    now: () => new Date(2026, 9, 19, 12),
    ...(opts.stdin !== undefined ? { readStdin: () => opts.stdin! } : {}),
  };
  const stub: typeof loadCatalog = async (): Promise<CatalogLoad> => ({ raw: fixtureCatalog, fetchedAt: '2026-10-19T00:00:00.000Z', stale: false });
  return runCli(argv, io, { loadCatalog: opts.loadCatalog ?? stub });
}

const pos = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 2 } });

function item(p: Partial<InventoryItem> & Pick<InventoryItem, 'file' | 'tier' | 'message'>): InventoryItem {
  const line = p.range?.start.line ?? 0;
  return {
    id: `${p.file}:${line}`, detector: 'test', ecosystem: 'runtime', name: 'x', rawVersion: '1', source: 'versionfile', context: 'test',
    range: pos(line), anchorFile: p.file, anchorRange: pos(line), ...p,
  };
}

export const sampleResult: ScanResult = {
  items: [
    item({ file: '.nvmrc', tier: 'red', product: 'nodejs', cycle: '16', message: 'nodejs 16 reached end of life on 2023-09-11 (.nvmrc).' }),
    item({ file: '.python-version', tier: 'orange', product: 'python', cycle: '3.13', message: 'python 3.13 active support ended on 2027-10-01; security fixes only until 2029-10-31 (.python-version).' }),
    item({ file: 'docker-compose.yml', tier: 'yellow', product: 'postgresql', cycle: '14', range: pos(2), anchorRange: pos(2), message: 'postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker image).' }),
    item({ file: 'legacy/.nvmrc', tier: 'red', product: 'nodejs', cycle: '12', ignoredBy: { kind: 'config', index: 0, line: 0, hasReason: false }, message: 'nodejs 12 reached end of life on 2022-04-30 (legacy/.nvmrc).' }),
    item({ file: 'tools.txt', tier: 'unknown', name: 'frobnicate', rawVersion: '9', message: 'frobnicate is not tracked by endoflife.date (tools.txt).' }),
  ],
  errors: [],
};
