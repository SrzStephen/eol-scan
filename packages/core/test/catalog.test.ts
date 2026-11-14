import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildCatalog, normalisePurl } from '../src/catalog.js';
import type { Ecosystem } from '../src/types.js';

const fixture = (f: string) => fileURLToPath(new URL(`../../../fixtures/${f}`, import.meta.url));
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
