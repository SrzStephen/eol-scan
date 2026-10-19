// Usage: node scripts/check-aliases.mjs
// Fetches the live endoflife.date catalog and verifies every alias target and
// every detector-hard-coded product id still exists. Exits 1 on any problem.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * @param {{ result: { name: string }[] }} raw
 * @param {Record<string, Record<string, string>>} aliases
 * @param {string[]} detectorProducts
 * @returns {string[]}
 */
export function checkAliases(raw, aliases, detectorProducts) {
  const names = new Set(raw.result.map((p) => p.name));
  const problems = [];
  for (const [eco, map] of Object.entries(aliases)) {
    if (eco === 'codenames') {
      // codenames is keyed by product id, not name → product
      for (const product of Object.keys(map)) if (!names.has(product)) problems.push(`aliases.codenames["${product}"] not in catalog`);
      continue;
    }
    for (const [key, target] of Object.entries(map)) {
      if (!names.has(target)) problems.push(`aliases.${eco}["${key}"] → "${target}" not in catalog`);
    }
  }
  for (const p of detectorProducts) {
    if (!names.has(p)) problems.push(`detector product "${p}" not in catalog`);
  }
  return problems;
}

async function main() {
  const aliases = JSON.parse(readFileSync(new URL('../packages/core/src/aliases.json', import.meta.url), 'utf8'));
  const { DETECTOR_PRODUCTS } = await import('../packages/core/src/detectors/products.ts');
  const res = await fetch('https://endoflife.date/api/v1/products/full');
  if (!res.ok) {
    console.error(`HTTP ${res.status} fetching the endoflife.date catalog`);
    process.exit(2);
  }
  const problems = checkAliases(await res.json(), aliases, DETECTOR_PRODUCTS);
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log('aliases OK');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
