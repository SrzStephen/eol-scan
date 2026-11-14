import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { buildCatalog } from '../../src/catalog.js';
import { DEFAULT_CONFIG } from '../../src/config/load.js';
import { allDetectors } from '../../src/detectors/index.js';
import { scan } from '../../src/engine/scan.js';
import type { RawCatalogFile } from '../../src/types.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p] }));

const pkg = '{\n  "dependencies": {\n    "@angular/core": "^15.0.0"\n  }\n}\n';

it('package-lock v3 uses top-level node_modules entries only', () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/@angular/core': { version: '15.2.10' }, 'node_modules/x/node_modules/@angular/core': { version: '14.0.0' } } }, null, 2);
  const f = run('package-lock.json', lock, { 'package.json': pkg });
  expect(f.map(x => [x.name, x.version, x.source, x.anchor?.file, x.anchor?.range.start.line])).toEqual([['@angular/core', '15.2.10', 'lock', 'package.json', 2]]);
  expect(f[0]!.optional).toBe(true);
});
it('package-lock v1 dependencies map', () => {
  const p = JSON.stringify({ dependencies: { '@angular/core': '^15.0.0', rxjs: '~7.8.0' } });
  const lock = JSON.stringify({ lockfileVersion: 1, dependencies: {
    '@angular/core': { version: '15.2.10', dependencies: { tslib: { version: '2.0.0' } } },
    rxjs: { version: '7.8.1' }, tslib: { version: '2.6.2' } } }, null, 2);
  const f = run('sub/package-lock.json', lock, { 'sub/package.json': p });
  expect(f.map(x => [x.name, x.version])).toEqual([['@angular/core', '15.2.10'], ['rxjs', '7.8.1']]);
});
it('no package.json → no anchor; range points at lock entry', () => {
  const lock = '{\n  "lockfileVersion": 3,\n  "packages": {\n    "node_modules/@angular/core": {\n      "version": "15.2.10"\n    }\n  }\n}\n';
  const f = run('package-lock.json', lock);
  expect(f).toHaveLength(1);
  expect(f[0]!.anchor).toBeUndefined();
  expect(f[0]!.range.start.line).toBe(4);
  expect(f[0]!.range.end.line).toBe(4);
});
it('yarn.lock classic and berry', () => {
  expect(run('yarn.lock', '"@angular/core@^15.0.0":\n  version "15.2.10"\n')[0]).toMatchObject({ name: '@angular/core', version: '15.2.10', source: 'lock' });
  expect(run('yarn.lock', '"@angular/core@npm:^15.0.0":\n  version: 15.2.10\n')[0]).toMatchObject({ name: '@angular/core', version: '15.2.10' });
});
it('yarn.lock restricted to direct deps when package.json exists', () => {
  const lock = 'tslib@^2.0.0:\n  version "2.6.2"\n\n"@angular/core@^15.0.0":\n  version "15.2.10"\n';
  const f = run('yarn.lock', lock, { 'package.json': pkg });
  expect(f.map(x => [x.name, x.version, x.range.start.line, x.anchor?.range.start.line])).toEqual([['@angular/core', '15.2.10', 4, 2]]);
});
it('package-lock in a workspaces root keeps member deps not listed in the root manifest', () => {
  const root = '{\n  "workspaces": ["packages/*"],\n  "devDependencies": {\n    "typescript": "^5.0.0"\n  }\n}\n';
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/@angular/core': { version: '15.2.10' }, 'node_modules/typescript': { version: '5.4.5' } } }, null, 2);
  const f = run('package-lock.json', lock, { 'package.json': root });
  expect(f.map(x => [x.name, x.version, x.anchor?.file, x.anchor?.range.start.line])).toEqual([['@angular/core', '15.2.10', undefined, undefined], ['typescript', '5.4.5', 'package.json', 3]]);
});
it('yarn.lock in a workspaces root keeps member deps not listed in the root manifest', () => {
  const root = '{\n  "workspaces": ["packages/*"],\n  "devDependencies": {\n    "typescript": "^5.0.0"\n  }\n}\n';
  const lock = '"@angular/core@^15.0.0":\n  version "15.2.10"\n\ntypescript@^5.0.0:\n  version "5.4.5"\n';
  const f = run('yarn.lock', lock, { 'package.json': root });
  expect(f.map(x => [x.name, x.version, x.anchor?.file])).toEqual([['@angular/core', '15.2.10', undefined], ['typescript', '5.4.5', 'package.json']]);
});
it('pnpm-lock v9 importers', () => {
  expect(run('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@angular/core':\n        specifier: ^15.0.0\n        version: 15.2.10(rxjs@7.8.1)\n")[0]).toMatchObject({ name: '@angular/core', version: '15.2.10' });
});
it('pnpm-lock importer anchors to its own package.json', () => {
  const t = "lockfileVersion: '9.0'\nimporters:\n  packages/a:\n    dependencies:\n      '@angular/core':\n        specifier: ^15.0.0\n        version: 15.2.10\n";
  const f = run('pnpm-lock.yaml', t, { 'packages/a/package.json': pkg });
  expect(f.map(x => [x.version, x.range.start.line, x.anchor?.file, x.anchor?.range.start.line])).toEqual([['15.2.10', 6, 'packages/a/package.json', 2]]);
});
it('scan: lock beats package.json range for the same product', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const cat = buildCatalog(JSON.parse(readFileSync(resolve(here, '../../../../fixtures/catalog.json'), 'utf8')) as RawCatalogFile);
  const r = await scan({ root: resolve(here, '../../../../fixtures/repos/js-lock'), config: DEFAULT_CONFIG, catalog: cat, today: '2026-10-19' });
  expect(r.errors).toEqual([]);
  expect(r.items.map(i => [i.name, i.product, i.source, i.version, i.tier, i.anchorFile])).toEqual([['@angular/core', 'angular', 'lock', '15.2.10', 'red', 'package.json']]);
});
