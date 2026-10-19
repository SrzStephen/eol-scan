import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p] }));

it('uv.lock / poetry.lock [[package]]', () => {
  expect(run('uv.lock', 'version = 1\n\n[[package]]\nname = "django"\nversion = "4.2.16"\n')[0]).toMatchObject({ ecosystem: 'pypi', name: 'django', version: '4.2.16', source: 'lock', optional: true });
  expect(run('poetry.lock', '[[package]]\nname = "Django"\nversion = "4.2.16"\n')[0]!.version).toBe('4.2.16');
});
it('uv.lock skips the editable project itself', () => {
  const t = '[[package]]\nname = "me"\nversion = "0.1.0"\nsource = { editable = "." }\n\n[[package]]\nname = "django"\nversion = "4.2.16"\nsource = { registry = "https://pypi.org/simple" }\n';
  expect(run('uv.lock', t).map(x => x.name)).toEqual(['django']);
});
it('Pipfile.lock packages and python_version', () => {
  const f = run('Pipfile.lock', JSON.stringify({ _meta: { requires: { python_version: '3.8' } }, default: { django: { version: '==4.2.16' } } }, null, 2));
  expect(f.map(x => [x.name, x.version, x.source, x.optional ?? false])).toEqual([['python', '3.8', 'lock', false], ['django', '4.2.16', 'lock', true]]);
});
it('requirements.txt pinned only, with comments, extras and markers', () => {
  expect(run('requirements.txt', '# deps\nDjango[argon2]==4.2.16 ; python_version >= "3.8"\nrequests>=2\n-r other.txt\n').map(x => [x.name, x.version, x.range.start.line])).toEqual([['Django', '4.2.16', 1]]);
});
it('Gemfile.lock specs and RUBY VERSION', () => {
  const t = 'GEM\n  specs:\n    rails (7.0.8)\n    rack (2.2.8)\n\nRUBY VERSION\n   ruby 3.1.4p223\n';
  expect(run('Gemfile.lock', t).map(x => [x.name, x.version, x.optional ?? false])).toEqual([['rails', '7.0.8', true], ['rack', '2.2.8', true], ['ruby', '3.1.4', false]]);
});
it('Gemfile.lock ignores nested dependency lines', () => {
  const t = 'GEM\n  specs:\n    rails (7.0.8)\n      rack (>= 2.2)\n';
  expect(run('Gemfile.lock', t).map(x => x.name)).toEqual(['rails']);
});
it('composer.lock packages', () => expect(run('composer.lock', JSON.stringify({ packages: [{ name: 'laravel/framework', version: 'v10.48.2' }] }))[0]).toMatchObject({ name: 'laravel/framework', version: '10.48.2' }));
it('packages.lock.json direct deps', () => {
  const t = JSON.stringify({ version: 1, dependencies: { 'net6.0': {
    'Newtonsoft.Json': { type: 'Direct', requested: '[13.0.1, )', resolved: '13.0.1' },
    'System.Memory': { type: 'Transitive', resolved: '4.5.5' } } } }, null, 2);
  const f = run('packages.lock.json', t);
  expect(f.map(x => [x.ecosystem, x.name, x.version, x.source, x.optional])).toEqual([['nuget', 'Newtonsoft.Json', '13.0.1', 'lock', true]]);
});
it('anchors to manifest dependency line when present', () => {
  const lock = 'GEM\n  specs:\n    rails (7.0.8)\n';
  const f = run('Gemfile.lock', lock, { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 7.0"\n' });
  expect(f[0]!.anchor!.file).toBe('Gemfile');
  expect(f[0]!.anchor!.range.start.line).toBe(1);
  expect(run('Gemfile.lock', lock)[0]!.anchor).toBeUndefined();
});
it('poetry.lock anchors to pyproject.toml poetry dependency line', () => {
  const py = '[tool.poetry]\nname = "x"\n\n[tool.poetry.dependencies]\npython = "^3.9"\nDjango = "^4.2"\n';
  const f = run('poetry.lock', '[[package]]\nname = "django"\nversion = "4.2.16"\n', { 'pyproject.toml': py });
  expect(f[0]!.anchor!.file).toBe('pyproject.toml');
  expect(f[0]!.anchor!.range.start.line).toBe(5);
});
it('uv.lock anchors to a sibling requirements file', () => {
  const f = run('sub/uv.lock', '[[package]]\nname = "django"\nversion = "4.2.16"\n', { 'sub/requirements.txt': '# x\ndjango==4.2.16\n' });
  expect(f[0]!.anchor).toMatchObject({ file: 'sub/requirements.txt' });
  expect(f[0]!.anchor!.range.start.line).toBe(1);
});
