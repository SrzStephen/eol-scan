#!/usr/bin/env bash
# Regenerates ts-snapshot.json from the TS yaml util (needs `npm ci` at the repo root).
# The file set must match `yaml_files()` in crates/eol-core/tests/yaml.rs:
# every *.yml/*.yaml under fixtures/ and under this directory, paths relative to the repo root.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../../../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$root"
mapfile -t files < <(find fixtures crates/eol-core/tests/data/yaml -type f \( -name '*.yml' -o -name '*.yaml' \) | LC_ALL=C sort)
"$root/node_modules/.bin/esbuild" "$here/ts-dump.ts" --bundle --platform=node --format=esm --packages=external \
  --outfile="$tmp/ts-dump.mjs" --log-level=warning
# The bundle imports `yaml` from node_modules; run it from the repo root so resolution works.
cp "$tmp/ts-dump.mjs" "$root/.ts-dump.tmp.mjs"
trap 'rm -rf "$tmp" "$root/.ts-dump.tmp.mjs"' EXIT
node "$root/.ts-dump.tmp.mjs" "${files[@]}" > "$here/ts-snapshot.json"
echo "wrote $here/ts-snapshot.json (${#files[@]} files)"
