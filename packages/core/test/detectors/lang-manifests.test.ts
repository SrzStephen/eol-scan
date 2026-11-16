import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));
const slice = (text: string, f: { range: { start: { line: number; character: number }; end: { character: number } } }) =>
  text.split('\n')[f.range.start.line]!.slice(f.range.start.character, f.range.end.character);

it('build.sbt scalaVersion -> scala', () => {
  const t = 'name := "x"\nThisBuild / scalaVersion := "2.13.12"\n';
  const f = run('build.sbt', t);
  expect(f).toEqual([expect.objectContaining({ product: 'scala', version: '2.13.12', ecosystem: 'runtime', source: 'range', context: 'build.sbt scalaVersion 2.13.12' })]);
  expect(slice(t, f[0]!)).toBe('2.13.12');
  expect(run('build.sbt', 'scalaVersion := "3.3.1"\n')[0]).toMatchObject({ version: '3.3.1' });
});
it('build.sbt ignores comments and other keys; .scalafmt.conf is ignored', () => {
  expect(run('build.sbt', '// scalaVersion := "2.12.0"\ncrossScalaVersions := Seq("2.12.18")\n')).toEqual([]);
  expect(run('.scalafmt.conf', 'version = "3.7.0"\nrunner.dialect = scala213\n')).toEqual([]);
});
it('mix.exs elixir requirement -> lower bound', () => {
  const t = 'def project do\n  [\n    app: :x,\n    elixir: "~> 1.14",\n  ]\nend\n';
  const f = run('mix.exs', t);
  expect(f).toEqual([expect.objectContaining({ product: 'elixir', version: '1.14', rawVersion: '~> 1.14', source: 'range', context: 'mix.exs elixir ~> 1.14' })]);
  expect(slice(t, f[0]!)).toBe('~> 1.14');
  expect(run('mix.exs', '  elixir: ">= 1.12.3"')[0]).toMatchObject({ version: '1.12.3' });
});
it('mix.exs ignores comments', () => expect(run('mix.exs', '# elixir: "~> 1.10"\n')).toEqual([]));
it('*.ps1 / *.psm1 #Requires -Version', () => {
  const t = '#Requires -Version 5.1\nWrite-Host hi\n';
  const f = run('scripts/build.ps1', t);
  expect(f).toEqual([expect.objectContaining({ product: 'powershell', version: '5.1', ecosystem: 'runtime', context: 'build.ps1 #Requires -Version 5.1' })]);
  expect(slice(t, f[0]!)).toBe('5.1');
  expect(run('mod.psm1', '#requires -version 7.2\n')[0]).toMatchObject({ product: 'powershell', version: '7.2' });
  expect(run('x.ps1', '#Requires -Modules Az\nWrite-Host 1\n')).toEqual([]);
});
it('*.psd1 PowerShellVersion', () => {
  const t = "@{\n  ModuleVersion = '1.0'\n  PowerShellVersion = '5.1'\n}\n";
  const f = run('mod.psd1', t);
  expect(f).toEqual([expect.objectContaining({ product: 'powershell', version: '5.1', context: 'mod.psd1 PowerShellVersion 5.1' })]);
  expect(slice(t, f[0]!)).toBe('5.1');
  expect(run('mod.psd1', '@{ PowerShellVersion = "7.0" }')[0]).toMatchObject({ version: '7.0' });
});
it("cpanfile requires 'perl'", () => {
  const t = "requires 'Moose', '2.0';\nrequires 'perl', '5.036';\n";
  const f = run('cpanfile', t);
  expect(f).toEqual([expect.objectContaining({ product: 'perl', version: '5.36', rawVersion: '5.036', ecosystem: 'runtime', context: "cpanfile requires 'perl' 5.036" })]);
  expect(slice(t, f[0]!)).toBe('5.036');
});
it('cpanfile perl version formats', () => {
  expect(run('cpanfile', "requires 'perl' => '5.010001';")[0]).toMatchObject({ version: '5.10.1' });
  expect(run('cpanfile', 'requires "perl", "v5.30.0";')[0]).toMatchObject({ version: '5.30.0' });
  expect(run('cpanfile', "requires 'perl', '5.8.8';")[0]).toMatchObject({ version: '5.8.8' });
  expect(run('cpanfile', "requires 'perl';")).toEqual([]);
});
it('#Requires accepts other flags before -Version', () => {
  const t = '#Requires -PSEdition Core -Version 7\n';
  const f = run('x.ps1', t);
  expect(f).toEqual([expect.objectContaining({ product: 'powershell', version: '7' })]);
  expect(slice(t, f[0]!)).toBe('7');
});
it('*.psd1 ignores commented PowerShellVersion', () => {
  expect(run('m.psd1', "@{\n  # PowerShellVersion = '3.0'\n  PowerShellVersion = '5.1' # min\n}\n").map(f => [f.version, f.range.start.line])).toEqual([['5.1', 2]]);
});
it('mix.exs compound requirement uses the lower bound', () => expect(run('mix.exs', '  elixir: ">= 1.14.0 and < 2.0.0",')[0]).toMatchObject({ version: '1.14.0' }));
it('*.psd1 keeps PowerShellVersion after a # inside a string on the same line', () => {
  const t = "@{ Description = 'C# tool'; PowerShellVersion = '5.1' }\n";
  const f = run('m.psd1', t);
  expect(f).toEqual([expect.objectContaining({ version: '5.1' })]);
  expect(slice(t, f[0]!)).toBe('5.1');
});
it('*.psd1 offsets survive astral characters in a comment', () => {
  const t = "# \u{1F680} note\nPowerShellVersion = '5.1'\n";
  const f = run('m.psd1', t);
  expect(f).toHaveLength(1);
  expect(slice(t, f[0]!)).toBe('5.1');
});
it("*.psd1 handles '' escapes inside strings before the key", () => {
  const t = "@{ Description = 'it''s # x'; PowerShellVersion = '5.1' }\n";
  const f = run('m.psd1', t);
  expect(f).toHaveLength(1);
  expect(slice(t, f[0]!)).toBe('5.1');
});
it('*.psd1 here-string containing # does not break later detection', () => {
  const t = "@{\n  Notes = @'\nuse # carefully \u{1F680}\n'@\n  PowerShellVersion = '7.2'\n}\n";
  const f = run('m.psd1', t);
  expect(f).toHaveLength(1);
  expect(slice(t, f[0]!)).toBe('7.2');
});
