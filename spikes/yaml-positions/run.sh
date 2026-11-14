#!/usr/bin/env bash
# THROWAWAY SPIKE (Task 2). Dumps TS and Rust scalar positions for the corpus and diffs them.
# Usage: spikes/yaml-positions/run.sh   (from anywhere)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$here/target/spike"
rm -rf "$out" && mkdir -p "$out/crlf"

# Corpus: every fixture YAML plus the spike corpus, and a CRLF copy of each.
mapfile -t files < <(find "$root/fixtures/repos" "$here/corpus" -type f \( -name '*.yml' -o -name '*.yaml' \) | sort)
crlf=()
for f in "${files[@]}"; do
  c="$out/crlf/$(basename "$(dirname "$f")")-$(basename "$f")"
  sed 's/$/\r/' "$f" > "$c"
  crlf+=("$c")
done
all=("${files[@]}" "${crlf[@]}")

"$root/node_modules/.bin/esbuild" "$here/ts-dump.ts" --bundle --platform=node --format=esm --packages=external --outfile="$out/ts-dump.mjs" --log-level=warning
node "$out/ts-dump.mjs" "${all[@]}" > "$out/ts.json"
cargo run -q --release --manifest-path "$here/Cargo.toml" -- "${all[@]}" > "$out/rust.json"
node "$here/compare.mjs" "$out/ts.json" "$out/rust.json"
