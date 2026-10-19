import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const cliDir = fileURLToPath(new URL('..', import.meta.url));
const dist = (f: string) => fileURLToPath(new URL(`../dist/${f}`, import.meta.url));

// Runs the BUILT output, which source-based tests cannot cover (e.g. unresolved dynamic requires in the bundle).
describe('built binaries', () => {
  beforeAll(() => {
    // Always rebuild (fast) so a stale dist cannot mask a bundling defect. A failing build throws and fails the suite.
    execFileSync(process.execPath, ['build.mjs'], { cwd: cliDir, stdio: 'pipe' });
  }, 60_000);

  it('eol-scan --help exits 0 and prints help', () => {
    const out = execFileSync(process.execPath, [dist('eol-scan.js'), '--help'], { encoding: 'utf8' });
    expect(out).toMatch(/usage|eol-scan/i);
    expect(out).toContain('--fail-on');
  });

  it('eol-lsp --stdio starts and stays alive without stderr exceptions', async () => {
    const child = spawn(process.execPath, [dist('eol-lsp.js'), '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let exited: number | null | undefined;
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('exit', (code) => (exited = code));
    await new Promise((r) => setTimeout(r, 1500));
    const alive = exited === undefined;
    child.kill();
    expect(stderr).not.toMatch(/Error|Cannot find module|exception/i);
    expect(alive).toBe(true);
  }, 15_000);
});
