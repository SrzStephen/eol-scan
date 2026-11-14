#!/usr/bin/env bash
# THROWAWAY SPIKE (Task 2). Builds the wasm + nodejs bindings and runs the worker_threads test.
# Needs: rustup target wasm32-unknown-unknown, `cargo install wasm-bindgen-cli --version 0.2.130`.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
cargo build -q --target wasm32-unknown-unknown --release
wasm-bindgen --target nodejs --out-dir target/pkg target/wasm32-unknown-unknown/release/spike_wasm_fetch.wasm
# The repo root package.json is "type": "module"; --target nodejs emits CommonJS.
echo '{ "type": "commonjs" }' > target/pkg/package.json
node --test test.mjs
