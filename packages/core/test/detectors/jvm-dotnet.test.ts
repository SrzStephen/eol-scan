import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p] }));

it('TargetFramework and TargetFrameworks', () => {
  expect(run('api/api.csproj', '<Project>\n  <PropertyGroup>\n    <TargetFramework>net6.0</TargetFramework>\n  </PropertyGroup>\n</Project>').map(f => [f.product, f.version, f.range.start.line, f.range.start.character])).toEqual([['dotnet', '6.0', 2, 21]]);
  expect(run('x.csproj', '<Project><PropertyGroup><TargetFrameworks>net8.0;net6.0-windows;netstandard2.0</TargetFrameworks></PropertyGroup></Project>').map(f => f.version)).toEqual(['8.0', '6.0']);
});
it('netstandard is skipped', () => expect(run('x.csproj', '<Project><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup></Project>')).toEqual([]));
it('netcoreapp maps to dotnet', () => expect(run('x.fsproj', '<Project><PropertyGroup><TargetFramework>netcoreapp3.1</TargetFramework></PropertyGroup></Project>')[0]).toMatchObject({ product: 'dotnet', version: '3.1', source: 'range' }));
it('Directory.Build.props is scanned', () => expect(run('Directory.Build.props', '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>')[0]).toMatchObject({ version: '8.0' }));
it('net4x maps to dotnetfx', () => expect(run('x.csproj', '<Project><PropertyGroup><TargetFramework>net48</TargetFramework></PropertyGroup></Project>')[0]).toMatchObject({ product: 'dotnetfx', version: '4.8' }));
it('pom.xml java version properties and spring-boot parent', () => {
  const pom = '<project>\n<parent>\n<groupId>org.springframework.boot</groupId>\n<artifactId>spring-boot-starter-parent</artifactId>\n<version>2.7.18</version>\n</parent>\n<properties>\n<java.version>11</java.version>\n</properties>\n</project>';
  const found = run('pom.xml', pom);
  expect(found.map(f => [f.ecosystem, f.name, f.version, f.range.start.line])).toEqual([
    ['maven', 'org.springframework.boot/spring-boot-starter-parent', '2.7.18', 4], ['runtime', 'java', '11', 7]]);
  expect(found.map(f => f.source)).toEqual(['lock', 'range']);
});
it.each([
  ['<maven.compiler.release>17</maven.compiler.release>', '17'],
  ['<maven.compiler.source>1.8</maven.compiler.source>', '8'],
])('pom %s', (prop, expected) => {
  expect(run('pom.xml', `<project><properties>${prop}</properties></project>`)[0].version).toBe(expected);
});
it('malformed pom.xml throws', () => expect(() => run('pom.xml', '<project><properties></project>')).toThrow(/Invalid XML/));
it('gradle toolchain and sourceCompatibility', () => {
  expect(run('build.gradle.kts', 'java {\n  toolchain {\n    languageVersion.set(JavaLanguageVersion.of(17))\n  }\n}\n')[0]).toMatchObject({ product: 'eclipse-temurin', version: '17', range: { start: { line: 2 } } });
  expect(run('build.gradle', "sourceCompatibility = '1.8'\n")[0].version).toBe('8');
  expect(run('build.gradle', 'java { sourceCompatibility = JavaVersion.VERSION_11 }')[0].version).toBe('11');
  const boot = run('build.gradle.kts', 'plugins { id("org.springframework.boot") version "2.7.18" }')[0];
  expect(boot).toMatchObject({ name: 'org.springframework.boot/spring-boot', version: '2.7.18', source: 'lock' });
});

it('gradle kotlin plugin versions map to kotlin', () => {
  const kts = 'plugins {\n  kotlin("jvm") version "1.9.22"\n  id("org.jetbrains.kotlin.plugin.spring") version "1.9.22"\n}\n';
  const f = run('build.gradle.kts', kts);
  expect(f.map(x => [x.product, x.version, x.range.start.line, x.range.start.character])).toEqual([['kotlin', '1.9.22', 1, 25], ['kotlin', '1.9.22', 2, 52]]);
  expect(f[0]).toMatchObject({ ecosystem: 'runtime', source: 'range', context: 'build.gradle.kts plugin kotlin("jvm") 1.9.22' });
  expect(run('build.gradle', "plugins { id 'org.jetbrains.kotlin.jvm' version '1.8.0' }")[0]).toMatchObject({ product: 'kotlin', version: '1.8.0' });
  expect(run('build.gradle.kts', '// kotlin("jvm") version "1.9.22"\n')).toEqual([]);
});
