import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const schemaPath = here('../../schema/eolrc.schema.json');

// Core reads the config schema from disk relative to its own source file, which breaks once bundled.
// Inline it into the bundle instead so the binary has no runtime file dependency.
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

// jsonc-parser's package main is a UMD build with dynamic requires (./impl/format) that esbuild cannot resolve
// when bundling. Point it at the ESM entry instead.
const jsoncEsm = createRequire(import.meta.url).resolve('jsonc-parser/package.json').replace(/package\.json$/, 'lib/esm/main.js');

const pkg = JSON.parse(readFileSync(here('./package.json'), 'utf8'));

await build({
  entryPoints: { 'eol-scan': here('./src/scan-main.ts'), 'eol-lsp': here('./src/lsp/main.ts') },
  outdir: here('./dist'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  alias: { 'jsonc-parser': jsoncEsm },
  external: Object.keys(pkg.dependencies),
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __eolCreateRequire } from 'node:module';",
      'const require = __eolCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  plugins: [inlineSchema],
  logLevel: 'info',
});
