#!/usr/bin/env node
// Captures golden outputs from the real built TypeScript CLI (packages/cli/dist/eol-scan.js) for every
// fixtures/repos/* directory: json, sarif and table, offline, with a frozen "today" (--today and a frozen wall clock via scripts/freeze-date.mjs) and the fixture catalog.
// The Rust port must reproduce these byte for byte.
//
// Regenerate: node scripts/capture-golden.mjs
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const TODAY = '2026-01-01';
const cli = join(root, 'packages/cli/dist/eol-scan.js');

const build = spawnSync(process.execPath, [join(root, 'packages/cli/build.mjs')], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
if (build.status !== 0) throw new Error('failed to build the TS CLI');

// Seed an offline cache with the fixture catalog (same layout the vscode smoke test uses).
const scratch = mkdtempSync(join(tmpdir(), 'eol-golden-'));
const cache = join(scratch, 'cache');
mkdirSync(cache);
cpSync(join(root, 'fixtures/catalog.json'), join(cache, 'catalog.json'));
writeFileSync(join(cache, 'meta.json'), JSON.stringify({
  etag: null, fetchedAt: '2026-01-01T00:00:00.000Z', schemaVersion: '1.2.1', apiBaseUrl: 'https://endoflife.date/api/v1',
}));

const out = join(root, 'golden');
rmSync(out, { recursive: true, force: true });
mkdirSync(out);

const reposDir = join(root, 'fixtures/repos');
const repos = readdirSync(reposDir).filter((n) => statSync(join(reposDir, n)).isDirectory()).sort();
const formats = [['json', 'json'], ['sarif', 'sarif'], ['table', 'txt']];

for (const repo of repos) {
  for (const [format, ext] of formats) {
    const r = spawnSync(process.execPath, ['--import', join(root, 'scripts/freeze-date.mjs'), cli, '--offline', '--today', TODAY, '--format', format, '.'], {
      cwd: join(reposDir, repo),
      env: { ...process.env, EOL_SCAN_CACHE_DIR: cache, NO_COLOR: '1' },
      encoding: 'utf8',
    });
    writeFileSync(join(out, `${repo}.${ext}`), r.stdout);
    // Non-empty stderr or a non-zero exit is part of the contract too (e.g. bad-config); record it.
    if (format === 'json' && (r.stderr !== '' || r.status !== 0)) {
      writeFileSync(join(out, `${repo}.stderr`), r.stderr.split(root).join('<root>/'));
      writeFileSync(join(out, `${repo}.exit`), `${r.status}\n`);
    }
    if (!existsSync(join(out, `${repo}.${ext}`))) throw new Error(`missing golden for ${repo}.${ext}`);
  }
}
rmSync(scratch, { recursive: true, force: true });
console.log(`golden: ${repos.length} repos -> ${out}`);
