import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { checkAliases } from '../../../scripts/check-aliases.mjs';
import { DETECTOR_PRODUCTS } from '../src/detectors/index.js';
import { tableProducts } from '../src/iac/resources.js';
import aliases from '../src/aliases.json' with { type: 'json' };
import type { RawCatalogFile } from '../src/types.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const fixtureRaw = JSON.parse(readFileSync(here('./fixtures/catalog.json'), 'utf8')) as RawCatalogFile;

it('reports alias targets missing from the catalog', () => {
  expect(checkAliases(fixtureRaw, { npm: { next: 'nextjs', foo: 'no-such-product' } }, ['nodejs'])).toEqual(['aliases.npm["foo"] → "no-such-product" not in catalog']);
});
it('reports hard-coded detector products missing from the catalog', () => {
  expect(checkAliases(fixtureRaw, {}, ['nodejs', 'no-such-detector-product'])).toEqual(['detector product "no-such-detector-product" not in catalog']);
});
it('passes for the committed aliases.json against the fixture', () => expect(checkAliases(fixtureRaw, aliases, DETECTOR_PRODUCTS)).toEqual([]));

it('DETECTOR_PRODUCTS covers every catalog product id literal used in detector sources', () => {
  const dir = here('../src/detectors/');
  // 'mysql' appears as an RDS engine name in terraform.ts; the product used there is amazon-rds-mysql.
  const names = new Set(fixtureRaw.result.map((p) => p.name));
  names.delete('mysql');
  const found = new Set<string>();
  for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.ts')) continue;
    for (const m of readFileSync(dir + f, 'utf8').matchAll(/(['"])([a-z][a-z0-9.-]*)\1/g)) if (names.has(m[2]!)) found.add(m[2]!);
  }
  expect([...found].filter((n) => !DETECTOR_PRODUCTS.includes(n))).toEqual([]);
});

it('every product the IaC resource table can produce is in DETECTOR_PRODUCTS and the fixture', () => {
  const names = new Set(fixtureRaw.result.map((p) => p.name));
  expect(tableProducts().filter((p) => !DETECTOR_PRODUCTS.includes(p) || !names.has(p))).toEqual([]);
});
