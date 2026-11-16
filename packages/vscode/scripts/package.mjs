// Stages dist/, media/ and a rewritten manifest, then runs vsce there. `--publish=vsce|ovsx` publishes the result.
import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stagedManifest } from './stage-manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const stage = `${root}.stage`;
const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8'));
const vsix = `${root}eol-scan-${pkg.version}.vsix`;

const publish = process.argv.find((a) => a.startsWith('--publish='))?.slice('--publish='.length);
if (publish !== undefined && publish !== 'vsce' && publish !== 'ovsx') {
  console.error(`unknown --publish target: ${publish}`);
  process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
writeFileSync(`${stage}/package.json`, `${JSON.stringify(stagedManifest(pkg), null, 2)}\n`);
cpSync(`${root}dist`, `${stage}/dist`, { recursive: true });
cpSync(`${root}media`, `${stage}/media`, { recursive: true });
copyFileSync(`${root}.vscodeignore`, `${stage}/.vscodeignore`);
for (const f of ['README.md', 'LICENSE', 'CHANGELOG.md']) if (existsSync(`${root}${f}`)) copyFileSync(`${root}${f}`, `${stage}/${f}`);

if (process.argv.includes('--stage-only')) process.exit(0); // leaves .stage in place for the smoke test

// A packaged (or published) VSIX must carry the wasm-opt'd module from the pinned binaryen.
const { BINARYEN_VERSION, buildInfoPath } = await import('./build-wasm.mjs');
const info = existsSync(buildInfoPath) ? JSON.parse(readFileSync(buildInfoPath, 'utf8')) : {};
if (info.wasmOpt !== BINARYEN_VERSION) {
  console.error(`refusing to package: the WASM module was built with wasm-opt ${info.wasmOpt ?? 'missing'}, not binaryen version_${BINARYEN_VERSION} (run: node build.mjs --release)`);
  process.exit(1);
}

const vsceBin = fileURLToPath(new URL('../../../node_modules/@vscode/vsce/vsce', import.meta.url));
const ovsxBin = fileURLToPath(new URL('../../../node_modules/ovsx/bin/ovsx', import.meta.url));
const exec = (bin, args) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: stage, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

if (publish) {
  // Package first so the published artifact is the .vsix listed by `unzip -l`.
  exec(vsceBin, ['package', '--no-dependencies', '--allow-missing-repository', '--out', vsix]);
  if (publish === 'vsce') exec(vsceBin, ['publish', '--packagePath', vsix]);
  else if (publish === 'ovsx') exec(ovsxBin, ['publish', vsix]);
  else process.exit(1);
} else {
  exec(vsceBin, ['package', '--no-dependencies', '--allow-missing-repository', '--out', vsix]);
}
rmSync(stage, { recursive: true, force: true });
