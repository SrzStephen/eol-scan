import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const schemaPath = here('../../schema/eolrc.schema.json');

// Same bundling workarounds as packages/cli/build.mjs: core reads its schema from disk (inline it), and
// jsonc-parser's UMD main cannot be bundled (use its ESM entry).
const inlineSchema = {
  name: 'inline-schema',
  setup(b) {
    b.onLoad({ filter: /config[\\/]load\.ts$/ }, (args) => {
      const src = readFileSync(args.path, 'utf8');
      const needle = /readFileSync\(new URL\('[^']*eolrc\.schema\.json', import\.meta\.url\), 'utf8'\)/;
      if (!needle.test(src)) throw new Error('inline-schema: schema read not found in core config/load.ts');
      const json = JSON.stringify(readFileSync(schemaPath, 'utf8'));
      return { contents: src.replace(needle, json), loader: 'ts', resolveDir: here('../core/src/config/') };
    });
  },
};
const jsoncEsm = createRequire(import.meta.url).resolve('jsonc-parser/package.json').replace(/package\.json$/, 'lib/esm/main.js');

// Extension host bundle. `vscode` is provided by the host.
await build({
  entryPoints: [here('./src/extension.ts')],
  outfile: here('./dist/extension.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // Only core's protocol constants are needed at runtime; avoid bundling the whole engine.
  alias: { '@eol-scan/core': here('../core/src/protocol.ts') },
  external: ['vscode'],
  logLevel: 'info',
});

// Language server bundle, spawned by the client over stdio.
await build({
  entryPoints: [here('../cli/src/lsp/main.ts')],
  outfile: here('./dist/server.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  alias: { 'jsonc-parser': jsoncEsm },
  banner: {
    js: [
      "import { createRequire as __eolCreateRequire } from 'node:module';",
      'const require = __eolCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  plugins: [inlineSchema],
  logLevel: 'info',
});
