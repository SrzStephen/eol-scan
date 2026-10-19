// Runs inside the extension host. EOL_SCAN_CACHE_DIR points at a pre-seeded cache and eol.offline is true (see run.ts).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as vscode from 'vscode';

const fixture = process.env['EOL_SMOKE_FIXTURE'] ?? '';

async function waitFor(cond: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

interface ExtensionApi { store: { counts(): { red: number } } }

const tests: [string, () => Promise<void> | void][] = [
  ['activates, publishes diagnostics and fills the tree', async () => {
    const ext = vscode.extensions.getExtension<ExtensionApi>('eol-scan.eol-scan');
    assert.ok(ext, 'extension eol-scan.eol-scan is installed');
    const api = await ext.activate();
    const uri = vscode.Uri.file(join(fixture, '.nvmrc'));
    await vscode.workspace.openTextDocument(uri);
    await waitFor(
      () => vscode.languages.getDiagnostics(uri).some((d) => d.code === 'EOL001' || (d.code as { value?: string } | undefined)?.value === 'EOL001'),
      'EOL001 diagnostic on .nvmrc');
    await waitFor(() => api.store.counts().red >= 2, 'two red items in the store');
    assert.ok(api.store.counts().red >= 2);
  }],
  ['extension host Node supports the system trust store API', () => {
    const tls = createRequire(__filename)('node:tls') as { getCACertificates?: unknown };
    assert.equal(typeof tls.getCACertificates, 'function', `process.versions.node = ${process.versions.node}`);
  }],
];

export async function run(): Promise<void> {
  const failures: string[] = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (e) {
      failures.push(name);
      console.error(`  FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} smoke test(s) failed`);
}
