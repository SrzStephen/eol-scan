import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildCatalog, normalisePurl } from '../src/catalog.js';
import type { Ecosystem } from '../src/types.js';

const fixture = (f: string) => fileURLToPath(new URL(`./fixtures/${f}`, import.meta.url));
const cat = buildCatalog(JSON.parse(readFileSync(fixture('catalog.json'), 'utf8')));

it('gets products by name', () => expect(cat.get('python')?.label).toBe('Python'));
it.each([
  ['docker', 'python', 'python'], ['docker', 'library/python', 'python'], ['docker', 'docker.io/library/node', 'nodejs'],
  ['docker', 'postgres', 'postgresql'], ['docker', 'alpine', 'alpine-linux'], ['docker', 'mcr.microsoft.com/dotnet/aspnet', 'dotnet'],
  ['npm', '@angular/core', 'angular'], ['npm', 'next', 'nextjs'], ['pypi', 'Django', 'django'], ['gem', 'rails', 'rails'],
  ['maven', 'org.springframework.boot/spring-boot', 'spring-boot'], ['composer', 'laravel/framework', 'laravel'],
  ['runtime', 'node', 'nodejs'], ['runtime', 'golang', 'go'],
  ['docker', 'library/alpine', 'alpine-linux'], ['docker', 'docker.io/library/ubuntu', 'ubuntu'],
])('resolve(%s, %s) → %s', (eco, name, product) => expect(cat.resolve(eco as Ecosystem, name)?.name).toBe(product));
it('returns undefined for libraries endoflife.date does not track', () => expect(cat.resolve('npm', 'left-pad')).toBeUndefined());
it('normalisePurl', () => {
  expect(normalisePurl('pkg:npm/%40angular/core@15.2.0')).toBe('pkg:npm/@angular/core');
  expect(normalisePurl('pkg:docker/library/python?tag=3.8')).toBe('pkg:docker/python');
  expect(normalisePurl('pkg:PyPI/Django')).toBe('pkg:pypi/django');
});
it('exposes ubuntu codenames', () => expect(cat.codenames('ubuntu').jammy).toBe('22.04'));

// Purl audit (Task 13)
import aliasJson from '../src/aliases.json' with { type: 'json' };
/** purl type → scannable Ecosystem; null = recognised but not a dependency ecosystem we scan (OS packages, installers, SCM). */
const PURL_TYPE_ECOSYSTEM: Record<string, import('../src/types.js').Ecosystem | null> = {
  npm: 'npm', pypi: 'pypi', gem: 'gem', composer: 'composer', maven: 'maven', nuget: 'nuget', golang: 'golang', docker: 'docker',
  oci: null, github: null, generic: null, swid: null,
  deb: null, rpm: null, apk: null, alpm: null,
  brew: null, chocolatey: null, scoop: null, winget: null,
};
const rawFixture = JSON.parse(readFileSync(fixture('catalog.json'), 'utf8')) as import('../src/types.js').RawCatalogFile;
const aliasCases = (['npm', 'pypi', 'gem', 'composer', 'maven'] as const).flatMap((eco) =>
  Object.entries((aliasJson as unknown as Record<string, Record<string, string>>)[eco]!).map(([k, v]) => [eco, k, v] as const));
it.each(aliasCases)('aliases.json %s %s still resolves to %s (override precedence)', (eco, name, product) =>
  expect(cat.resolve(eco, name)?.name).toBe(product));
it('docker purl pkg:docker/library/postgres maps to the postgres image name', () => {
  expect(cat.resolve('docker', 'postgres')?.name).toBe('postgresql');
  expect(cat.resolve('docker', 'docker.io/library/postgres')?.name).toBe('postgresql');
});
it('every purl type in the fixture has an Ecosystem table entry', () => {
  const types = new Set<string>();
  for (const p of rawFixture.result) for (const i of p.identifiers) if (i.type === 'purl') types.add(normalisePurl(i.id).slice(4).split('/')[0]!);
  expect([...types].filter((t) => !(t in PURL_TYPE_ECOSYSTEM))).toEqual([]);
  for (const [t, e] of Object.entries({ npm: 'npm', pypi: 'pypi', gem: 'gem', composer: 'composer', maven: 'maven', nuget: 'nuget', golang: 'golang', docker: 'docker' })) expect(PURL_TYPE_ECOSYSTEM[t]).toBe(e);
  expect(PURL_TYPE_ECOSYSTEM['github']).toBeNull();
});
