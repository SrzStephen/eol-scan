import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildWasm, pkgDir } from './scripts/build-wasm.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dist = here('./dist');

// The language server is Rust compiled to WASM (crates/eol-wasm). EOL_SKIP_WASM=1 reuses an
// existing crates/eol-wasm/pkg build.
if (process.env.EOL_SKIP_WASM !== '1') buildWasm();

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

// Extension host bundle. `vscode` is provided by the host.
await build({
  entryPoints: [here('./src/extension.ts')],
  outfile: join(dist, 'extension.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // Only core's protocol constants are needed at runtime; avoid bundling the whole engine.
  alias: { '@eol-scan/core': here('../core/src/protocol.ts') },
  external: ['vscode'],
  logLevel: 'info',
});

// Worker hosting the WASM language server. The wasm-bindgen glue (CommonJS) is bundled in and
// loads `${__dirname}/eol_wasm_bg.wasm`, so the module sits next to the bundle.
await build({
  entryPoints: [here('./src/wasm-worker.ts')],
  outfile: join(dist, 'wasm-worker.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  alias: { 'eol-wasm': join(pkgDir, 'eol_wasm.js') },
  logLevel: 'info',
});
copyFileSync(join(pkgDir, 'eol_wasm_bg.wasm'), join(dist, 'eol_wasm_bg.wasm'));
