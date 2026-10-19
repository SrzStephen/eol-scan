// Bundles the smoke entry points to CJS (the package is "type": "module"), then runs the launcher under xvfb when headless.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['vscode'], logLevel: 'warning' };
await build({ ...common, entryPoints: [here('./index.ts')], outfile: here('../../dist-smoke/index.cjs') });
await build({ ...common, entryPoints: [here('./run.ts')], outfile: here('../../dist-smoke/run.cjs') });

if (process.argv.includes('--run')) {
  const launcher = [process.execPath, here('../../dist-smoke/run.cjs')];
  const headless = process.platform === 'linux' && !process.env['DISPLAY'];
  const [cmd, ...args] = headless ? ['xvfb-run', '-a', ...launcher] : launcher;
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.error) console.error(r.error.message);
  process.exit(r.status ?? 1);
}
