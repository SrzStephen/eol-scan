import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true }))
    .flatMap(d => d.detect({ path, text }, { readFile: p => files[p] }));

const yml = [
  'image: ubuntu:20.04',
  'default:',
  '  image: { name: "python:3.8" }',
  'variables:',
  '  PG: "13"',
  'test:',
  '  image:',
  '    name: node:16',
  '    entrypoint: [""]',
  '  services:',
  '    - postgres:$PG',
  '    - name: redis:6',
  '      alias: cache',
  '.template:',
  '  image: golang:1.21',
  'include:',
  '  - local: ci/build.yml',
  '  - project: other/repo',
  '    file: x.yml',
].join('\n');

it('finds every image form', () => {
  expect(run('.gitlab-ci.yml', yml, { 'ci/build.yml': 'build:\n  image: maven:3.8-eclipse-temurin-11\n' }).map(f => [f.file, f.name, f.version, f.range.start.line])).toEqual([
    ['.gitlab-ci.yml', 'ubuntu', '20.04', 0], ['.gitlab-ci.yml', 'python', '3.8', 2], ['.gitlab-ci.yml', 'node', '16', 7],
    ['.gitlab-ci.yml', 'postgres', '13', 10], ['.gitlab-ci.yml', 'redis', '6', 11], ['.gitlab-ci.yml', 'golang', '1.21', 14],
    ['ci/build.yml', 'maven', '3.8', 1], ['ci/build.yml', 'eclipse-temurin', '11', 1]]);
});
it('context names the job', () => expect(run('.gitlab-ci.yml', 'test:\n  image: node:16\n')[0]!.context).toBe('.gitlab-ci.yml job "test" image node:16'));
it('string-form include and missing local include are tolerated', () => {
  const f = run('.gitlab-ci.yml', 'image: alpine:3.18\ninclude: ci/build.yml\n', { 'ci/build.yml': 'build:\n  image: node:18\n' });
  expect(f.map(x => [x.file, x.name, x.version])).toEqual([['.gitlab-ci.yml', 'alpine', '3.18'], ['ci/build.yml', 'node', '18']]);
  const g = run('.gitlab-ci.yml', 'image: alpine:3.18\ninclude:\n  - local: ci/missing.yml\n');
  expect(g.map(x => [x.file, x.name, x.version])).toEqual([['.gitlab-ci.yml', 'alpine', '3.18']]);
});
it('include cycles do not loop', () => {
  const f = run('.gitlab-ci.yml', 'image: alpine:3.18\ninclude:\n  - local: ci/a.yml\n', {
    'ci/a.yml': 'a:\n  image: node:18\ninclude:\n  - local: .gitlab-ci.yml\n',
    '.gitlab-ci.yml': 'image: alpine:3.18\ninclude:\n  - local: ci/a.yml\n',
  });
  expect(f).toHaveLength(2);
  expect(f.map(x => [x.file, x.name])).toEqual([['.gitlab-ci.yml', 'alpine'], ['ci/a.yml', 'node']]);
});
it('variable defined only at job level is used for that job', () => {
  const f = run('.gitlab-ci.yml', 'test:\n  variables:\n    V: "14"\n  image: postgres:$V\nother:\n  image: postgres:$V\n');
  expect(f.map(x => [x.name, x.version, x.range.start.line])).toEqual([['postgres', '14', 3]]);
});
