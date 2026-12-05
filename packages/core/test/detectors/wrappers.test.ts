import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));

it('gradle-wrapper.properties distributionUrl -> gradle', () => {
  const t = 'distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://services.gradle.org/distributions/gradle-8.5-bin.zip\nzipStoreBase=GRADLE_USER_HOME\n';
  const f = run('gradle/wrapper/gradle-wrapper.properties', t);
  expect(f).toEqual([expect.objectContaining({ product: 'gradle', version: '8.5', rawVersion: '8.5', ecosystem: 'runtime', source: 'versionfile' })]);
  expect(t.split('\n')[1]!.slice(f[0]!.range.start.character, f[0]!.range.end.character)).toBe('8.5');
  expect(f[0]!.range.start.line).toBe(1);
  expect(f[0]!.context).toBe('gradle-wrapper.properties gradle 8.5');
});
it('gradle wrapper -all zip and nested project', () => {
  expect(run('sub/gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=https\\://services.gradle.org/distributions/gradle-7.6.4-all.zip\n')[0]).toMatchObject({ product: 'gradle', version: '7.6.4' });
});
it('gradle wrapper without a parseable url emits nothing', () => expect(run('gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=file:///opt/gradle.zip\n')).toEqual([]));
it('maven-wrapper.properties distributionUrl -> apache-maven', () => {
  const t = 'wrapperVersion=3.3.2\ndistributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.6/apache-maven-3.9.6-bin.zip\n';
  const f = run('.mvn/wrapper/maven-wrapper.properties', t);
  expect(f).toEqual([expect.objectContaining({ product: 'apache-maven', version: '3.9.6', source: 'versionfile', ecosystem: 'runtime' })]);
  expect(f[0]!.range.start.line).toBe(1);
  expect(t.split('\n')[1]!.slice(f[0]!.range.start.character, f[0]!.range.end.character)).toBe('3.9.6');
});
it('.bazelversion -> bazel', () => {
  expect(run('.bazelversion', '7.0.2\n')).toEqual([expect.objectContaining({ product: 'bazel', version: '7.0.2', context: '.bazelversion 7.0.2' })]);
  expect(run('.bazelversion', 'rolling\n')).toEqual([]);
  expect(run('.bazelversion', 'last_green\n')).toEqual([]);
});
it('.terraform-version -> terraform', () => {
  expect(run('.terraform-version', '1.5.7\n')).toEqual([expect.objectContaining({ product: 'terraform', version: '1.5.7', context: '.terraform-version 1.5.7' })]);
  expect(run('.terraform-version', 'v1.5.7\n')[0]).toMatchObject({ version: '1.5.7' });
  expect(run('.terraform-version', 'latest\n')).toEqual([]);
  expect(run('.terraform-version', 'latest:^1.5\n')).toEqual([]);
});
it('.opentofu-version -> opentofu, one finding (terraform detector does not duplicate it)', () => {
  const f = run('.opentofu-version', '1.6.2\n');
  expect(f).toEqual([expect.objectContaining({ product: 'opentofu', version: '1.6.2', detector: 'opentofu-version' })]);
});
