import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p] }));

it('package.json engines.node and dependencies', () => {
  const t = '{\n  "engines": { "node": ">=16" },\n  "dependencies": { "@angular/core": "^15.2.0", "left-pad": "1.3.0" },\n  "devDependencies": { "electron": "~22.0.0" }\n}\n';
  expect(run('package.json', t).map(f => [f.ecosystem, f.name, f.product, f.version, f.optional ?? false, f.range.start.line])).toEqual([
    ['runtime', 'node', 'nodejs', '16.0.0', false, 1],
    ['npm', '@angular/core', undefined, '15.2.0', true, 2], ['npm', 'left-pad', undefined, '1.3.0', true, 2],
    ['npm', 'electron', undefined, '22.0.0', true, 3]]);
});
it('source is range', () => expect(run('package.json', '{"engines":{"node":">=16"}}')[0]!.source).toBe('range'));
it('context strings', () => expect(run('package.json', '{"engines":{"node":">=16"}}')[0]!.context).toBe('package.json engines.node >=16'));
it('workspace:/file:/git deps skipped', () => {
  const t = '{"dependencies":{"local-pkg":"workspace:*","file-pkg":"file:../x","git-pkg":"git+https://github.com/x/y.git","left-pad":"1.3.0"}}';
  expect(run('package.json', t).map(f => f.name)).toEqual(['left-pad']);
});
it('pyproject requires-python (PEP 621 and poetry)', () => {
  expect(run('pyproject.toml', '[project]\nrequires-python = ">=3.8"\ndependencies = ["Django>=4.2,<5"]\n').map(f => [f.name, f.version, f.range.start.line])).toEqual([['python', '3.8', 1], ['Django', '4.2', 2]]);
  expect(run('pyproject.toml', '[tool.poetry.dependencies]\npython = "^3.9"\ndjango = "^4.2"\n').map(f => [f.name, f.version])).toEqual([['python', '3.9'], ['django', '4.2']]);
});
it('Gemfile ruby and gems', () => expect(run('Gemfile', 'source "https://rubygems.org"\nruby "~> 3.1"\ngem "rails", "~> 7.0.4"\n').map(f => [f.name, f.version, f.range.start.line])).toEqual([['ruby', '3.1', 1], ['rails', '7.0.4', 2]]));
it('composer.json php and packages', () => expect(run('composer.json', '{"require":{"php":"^8.1","laravel/framework":"^10.0","ext-json":"*"}}').map(f => [f.name, f.version])).toEqual([['php', '8.1'], ['laravel/framework', '10.0']]));
it('unparseable range → finding with version undefined (unknown)', () => expect(run('package.json', '{"engines":{"node":"<20"}}')[0]!.version).toBeUndefined());
it('malformed pyproject.toml throws', () => expect(() => run('pyproject.toml', '[project\nrequires-python = ')).toThrow(/Invalid pyproject TOML/));
it('malformed package.json throws', () => expect(() => run('package.json', '{"engines": {"node": ">=16"')).toThrow(/Invalid JSON/));
it('malformed composer.json throws', () => expect(() => run('composer.json', '{"require": {"php": "^8.1",,}')).toThrow(/Invalid JSON/));
it('peer/optional/dev-group dependency paths are not scanned', () => {
  expect(run('package.json', '{"peerDependencies":{"react":"^17.0.0"},"optionalDependencies":{"fsevents":"2.3.0"}}')).toEqual([]);
  expect(run('pyproject.toml', '[project.optional-dependencies]\ndev = ["pytest>=7.0"]\n[tool.poetry.group.dev.dependencies]\npytest = "^7.0"\n')).toEqual([]);
});

it('packageManager pnpm and yarn map to their products', () => {
  const t = '{\n  "packageManager": "pnpm@8.15.0"\n}\n';
  const f = run('package.json', t);
  expect(f).toEqual([expect.objectContaining({ ecosystem: 'runtime', product: 'pnpm', name: 'pnpm', version: '8.15.0', rawVersion: '8.15.0', source: 'versionfile', context: 'package.json packageManager pnpm@8.15.0' })]);
  expect(f[0]!.range).toEqual({ start: { line: 1, character: 26 }, end: { line: 1, character: 32 } });
  expect(run('package.json', '{"packageManager":"yarn@3.6.1+sha224.abc"}')[0]).toMatchObject({ product: 'yarn', version: '3.6.1', rawVersion: '3.6.1' });
});
it('packageManager npm, malformed and non-string values emit nothing', () => {
  expect(run('package.json', '{"packageManager":"npm@10.2.0"}')).toEqual([]);
  expect(run('package.json', '{"packageManager":"pnpm"}')).toEqual([]);
  expect(run('package.json', '{"packageManager":7}')).toEqual([]);
});
