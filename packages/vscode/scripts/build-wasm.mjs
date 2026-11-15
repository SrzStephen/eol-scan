// Builds the language server WASM module and its Node glue into crates/eol-wasm/pkg/.
//
//   cargo build --target wasm32-unknown-unknown --profile wasm-release -p eol-wasm
//   wasm-bindgen --target nodejs (CLI version must equal the wasm-bindgen crate in Cargo.lock)
//   wasm-opt -Oz (binaryen BINARYEN_VERSION, found via $WASM_OPT, PATH, or wasm-pack's cache)
//
// wasm-opt is optional for local builds (skipped with a warning), but REQUIRED, at exactly
// BINARYEN_VERSION, when CI=true or for a release build (`node build.mjs --release`, used by
// `npm run package`), so a published VSIX is always the reproducible optimised module. The result is
// recorded in crates/eol-wasm/pkg/build-info.json, which scripts/package.mjs checks.
//
// Needs: rustup target add wasm32-unknown-unknown (rust-toolchain.toml does it);
// cargo install --locked wasm-bindgen-cli --version <Cargo.lock version>; binaryen BINARYEN_VERSION
// (https://github.com/WebAssembly/binaryen/releases).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
export const pkgDir = join(repo, 'crates/eol-wasm/pkg');
const wasmIn = join(repo, 'target/wasm32-unknown-unknown/wasm-release/eol_wasm.wasm');
export const buildInfoPath = join(pkgDir, 'build-info.json');
/** The binaryen release CI installs; keep in sync with .github/workflows/*.yml (BINARYEN_VERSION). */
export const BINARYEN_VERSION = '133';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: repo, stdio: 'inherit', ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
  return r;
}

function lockedVersion(name) {
  const lock = readFileSync(join(repo, 'Cargo.lock'), 'utf8');
  const m = lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`));
  if (!m) throw new Error(`${name} not found in Cargo.lock`);
  return m[1];
}

function findWasmOpt() {
  if (process.env.WASM_OPT) return process.env.WASM_OPT;
  const onPath = spawnSync('wasm-opt', ['--version'], { encoding: 'utf8' });
  if (!onPath.error && onPath.status === 0) return 'wasm-opt';
  const cache = join(homedir(), '.cache/.wasm-pack');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter((n) => n.startsWith('wasm-opt-')).sort().reverse()) {
      const bin = join(cache, d, 'bin', process.platform === 'win32' ? 'wasm-opt.exe' : 'wasm-opt');
      if (existsSync(bin)) return bin;
    }
  }
  return undefined;
}

function wasmOptVersion(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return undefined;
  return r.stdout.match(/version (\d+)/)?.[1];
}

/** @param {{ requireWasmOpt?: boolean }} [opts] */
export function buildWasm(opts = {}) {
  const requireWasmOpt = opts.requireWasmOpt || process.env.CI === 'true';
  const want = lockedVersion('wasm-bindgen');
  const have = spawnSync('wasm-bindgen', ['--version'], { encoding: 'utf8' });
  if (have.error || have.status !== 0) {
    throw new Error(`wasm-bindgen CLI not found; install it with: cargo install --locked wasm-bindgen-cli --version ${want}`);
  }
  const got = have.stdout.trim().split(/\s+/)[1];
  if (got !== want) throw new Error(`wasm-bindgen CLI ${got} does not match the wasm-bindgen crate ${want} (cargo install --locked wasm-bindgen-cli --version ${want})`);

  run('cargo', ['build', '--target', 'wasm32-unknown-unknown', '--profile', 'wasm-release', '-p', 'eol-wasm']);
  run('wasm-bindgen', ['--target', 'nodejs', '--out-dir', pkgDir, wasmIn]);
  // --target nodejs emits CommonJS; the repo is "type": "module".
  writeFileSync(join(pkgDir, 'package.json'), '{ "type": "commonjs" }\n');

  const wasm = join(pkgDir, 'eol_wasm_bg.wasm');
  const before = statSync(wasm).size;
  const wasmOpt = findWasmOpt();
  const optVersion = wasmOpt && wasmOptVersion(wasmOpt);
  if (requireWasmOpt) {
    if (!wasmOpt) throw new Error(`wasm-opt is required for CI/release builds: install binaryen version_${BINARYEN_VERSION} (or set WASM_OPT)`);
    if (optVersion !== BINARYEN_VERSION) throw new Error(`wasm-opt ${wasmOpt} is binaryen version ${optVersion ?? 'unknown'}, but CI/release builds need version_${BINARYEN_VERSION}`);
  }
  if (wasmOpt) {
    // The features rustc enables by default for wasm32-unknown-unknown.
    const features = ['bulk-memory', 'nontrapping-float-to-int', 'sign-ext', 'mutable-globals', 'reference-types', 'multivalue'];
    run(wasmOpt, ['-Oz', ...features.map((f) => `--enable-${f}`), wasm, '-o', `${wasm}.opt`]);
    renameSync(`${wasm}.opt`, wasm);
    console.log(`wasm-opt -Oz: ${before} -> ${statSync(wasm).size} bytes`);
  } else {
    console.warn(`warning: wasm-opt not found (set WASM_OPT or install binaryen); eol_wasm_bg.wasm left unoptimised (${before} bytes)`);
  }
  writeFileSync(buildInfoPath, `${JSON.stringify({ wasmBindgen: want, wasmOpt: wasmOpt ? (optVersion ?? 'unknown') : null }, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) buildWasm({ requireWasmOpt: process.argv.includes('--release') });
