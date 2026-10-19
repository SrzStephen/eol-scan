// Launches VS Code with the extension under test against a pre-seeded offline cache.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  // The staged manifest carries the real extension id (eol-scan.eol-scan); see scripts/package.mjs --stage-only.
  const packageRoot = resolve(__dirname, '..');
  const extensionDevelopmentPath = resolve(packageRoot, '.stage');
  const scratch = mkdtempSync(join(tmpdir(), 'eol-smoke-'));

  const cache = join(scratch, 'cache');
  mkdirSync(cache);
  cpSync(resolve(packageRoot, '../core/test/fixtures/catalog.json'), join(cache, 'catalog.json'));
  writeFileSync(join(cache, 'meta.json'), JSON.stringify({
    etag: null, fetchedAt: new Date().toISOString(), schemaVersion: '1.2.1', apiBaseUrl: 'https://endoflife.date/api/v1',
  }));

  const workspace = join(scratch, 'fixture');
  cpSync(resolve(packageRoot, 'test/smoke/fixture'), workspace, { recursive: true });

  const userData = join(scratch, 'user-data');
  mkdirSync(join(userData, 'User'), { recursive: true });
  writeFileSync(join(userData, 'User', 'settings.json'), JSON.stringify({ 'eol.offline': true, 'security.workspace.trust.enabled': false }));

  await runTests({
    extensionDevelopmentPath,
    extensionTestsPath: resolve(__dirname, 'index.cjs'),
    launchArgs: [workspace, '--user-data-dir', userData, '--disable-extensions', '--disable-gpu'],
    extensionTestsEnv: { EOL_SCAN_CACHE_DIR: cache, EOL_SMOKE_FIXTURE: workspace },
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
