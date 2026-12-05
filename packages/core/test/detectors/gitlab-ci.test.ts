import { posix } from 'node:path';
import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const listDir = (files: Record<string, string>) => (dir: string): string[] => {
  const d = dir ? posix.normalize(dir).replace(/\/$/, '') : '';
  const pre = d && d !== '.' ? `${d}/` : '';
  return [...new Set(Object.keys(files).filter(k => k.startsWith(pre)).map(k => k.slice(pre.length).split('/')[0]!))];
};
const run = (path: string, text: string, files: Record<string, string> = {}, warnings: string[] = []) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true }))
    .flatMap(d => d.detect({ path, text }, { readFile: p => files[p] ?? (p.includes('..') && !p.startsWith('..') ? files[posix.normalize(p)] : undefined), listDir: listDir(files), warn: (file, message) => warnings.push(`${file}: ${message}`) }));
/** Runs the root `.gitlab-ci.yml` of `files`. */
const pipe = (files: Record<string, string>, warnings: string[] = [], path = '.gitlab-ci.yml') => run(path, files[path]!, files, warnings);
const rows = (fs: { file: string; name: string; version?: string; range: { start: { line: number } } }[]) =>
  fs.map(f => [f.file, f.name, f.version, f.range.start.line]);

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
    ['.gitlab-ci.yml', 'gitlab include', undefined, 17],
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

describe('extends', () => {
  it('string extends: the image is reported where it is written, used by the job', () => {
    const f = pipe({ '.gitlab-ci.yml': '.base:\n  image: postgres:13\na:\n  extends: .base\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '13', 1]]);
    expect(f[0]!.context).toBe('.gitlab-ci.yml job ".base" image postgres:13 (used by a via extends .base)');
  });
  it('list extends merges every parent', () => {
    const f = pipe({ '.gitlab-ci.yml': '.a:\n  image: node:16\n.b:\n  services:\n    - redis:6\nj:\n  extends: [.a, .b]\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'node', '16', 1], ['.gitlab-ci.yml', 'redis', '6', 4]]);
    expect(f.map(x => x.context)).toEqual([
      '.gitlab-ci.yml job ".a" image node:16 (used by j via extends .a)',
      '.gitlab-ci.yml job ".b" service redis:6 (used by j via extends .b)']);
  });
  it('3-level extends: variables from a middle level resolve an image from the top', () => {
    const f = pipe({ '.gitlab-ci.yml': [
      '.l1:', '  image: postgres:$V', '.l2:', '  extends: .l1', '  variables:', '    V: "13"', '.l3:', '  extends: .l2', 'j:', '  extends: .l3'].join('\n') });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '13', 1]]);
  });
  it('job keys override parent keys; maps deep-merge', () => {
    const f = pipe({ '.gitlab-ci.yml': [
      '.base:', '  image: postgres:$V', '  variables:', '    V: "12"', '    W: "x"', 'j:', '  extends: .base', '  variables:', '    V: "15"'].join('\n') });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '15', 1]]);
  });
  it('cycles terminate', () => {
    const f = pipe({ '.gitlab-ci.yml': '.a:\n  extends: .b\n.b:\n  extends: .a\n  image: node:16\nj:\n  extends: .a\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'node', '16', 4]]);
  });
  const chain = (n: number): string => {
    const lines = ['j:', '  image: postgres:$V', '  extends: .l1'];
    for (let i = 1; i < n; i++) lines.push(`.l${i}:`, `  extends: .l${i + 1}`);
    lines.push(`.l${n}:`, '  variables:', '    V: "13"');
    return lines.join('\n');
  };
  it('resolves 11 levels of extends', () => expect(rows(pipe({ '.gitlab-ci.yml': chain(11) }))).toEqual([['.gitlab-ci.yml', 'postgres', '13', 1]]));
  it('stops beyond 11 levels', () => expect(pipe({ '.gitlab-ci.yml': chain(12) })).toEqual([]));
  it('an image inherited by two jobs is one finding listing both', () => {
    const f = pipe({ '.gitlab-ci.yml': '.base:\n  image: node:16\nbuild:\n  extends: .base\ntest:\n  extends: .base\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'node', '16', 1]]);
    expect(f[0]!.context).toBe('.gitlab-ci.yml job ".base" image node:16 (used by build, test via extends .base)');
  });
  it('different variable values give one finding per resolved image', () => {
    const f = pipe({ '.gitlab-ci.yml': '.base:\n  image: postgres:$V\na:\n  extends: .base\n  variables: { V: "13" }\nb:\n  extends: .base\n  variables: { V: "14" }\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '13', 1], ['.gitlab-ci.yml', 'postgres', '14', 1]]);
  });
  it('inherit: variables keeps only the listed globals, or none', () => {
    const vars = 'variables:\n  A: "13"\n  B: "14"\n';
    expect(rows(pipe({ '.gitlab-ci.yml': `${vars}j:\n  inherit:\n    variables: [B]\n  image: postgres:$B\nk:\n  inherit:\n    variables: [B]\n  image: mysql:$A\n` })))
      .toEqual([['.gitlab-ci.yml', 'postgres', '14', 6]]);
    expect(pipe({ '.gitlab-ci.yml': `${vars}j:\n  inherit:\n    variables: false\n  image: postgres:$A\n` })).toEqual([]);
  });
  it('default image used by jobs without their own image', () => {
    const f = pipe({ '.gitlab-ci.yml': 'default:\n  image: node:16\na:\n  script: x\nb:\n  image: node:18\n' });
    expect(f.map(x => x.context)).toEqual(['.gitlab-ci.yml default image node:16 (used by a via default)', '.gitlab-ci.yml job "b" image node:18']);
  });
});

describe('!reference', () => {
  it('resolves a referenced image and services', () => {
    const f = pipe({ '.gitlab-ci.yml': [
      '.base:', '  image: node:16', '.svc:', '  services:', '    - redis:6',
      'j:', '  image: !reference [.base, image]', '  services:', '    - !reference [.svc, services]', '    - postgres:13'].join('\n') });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'node', '16', 1], ['.gitlab-ci.yml', 'redis', '6', 4], ['.gitlab-ci.yml', 'postgres', '13', 9]]);
    expect(f[0]!.context).toBe('.gitlab-ci.yml job ".base" image node:16 (used by j via !reference .base)');
  });
  it('a reference to a variable value', () => {
    const f = pipe({ '.gitlab-ci.yml': '.vars:\n  variables:\n    PG: "13"\nj:\n  variables:\n    PG: !reference [.vars, variables, PG]\n  image: postgres:$PG\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '13', 6]]);
  });
});

describe('variables', () => {
  it('root variables resolve an image in an included file', () => {
    const f = pipe({ '.gitlab-ci.yml': 'variables:\n  PG: "13"\ninclude: ci/db.yml\n', 'ci/db.yml': 'db:\n  image: postgres:$PG\n' });
    expect(rows(f)).toEqual([['ci/db.yml', 'postgres', '13', 1]]);
  });
  it("an included file's global variable resolves a root job", () => {
    const f = pipe({ '.gitlab-ci.yml': 'include: ci/vars.yml\nj:\n  image: postgres:$PG\n', 'ci/vars.yml': 'variables:\n  PG: "14"\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '14', 2]]);
  });
  it('nested variables expand', () => {
    const f = pipe({ '.gitlab-ci.yml': 'variables:\n  PG: "13"\n  IMG: postgres:$PG\nj:\n  image: $IMG\n' });
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'postgres', '13', 4]]);
  });
  it('self-referencing variables terminate', () => {
    expect(pipe({ '.gitlab-ci.yml': 'variables:\n  A: $A$A\nj:\n  image: postgres:$A\n' })).toEqual([]);
  });
});

describe('includes', () => {
  const ci = { 'ci/a.yml': 'a:\n  image: node:16\n', 'ci/b.yml': 'b:\n  image: node:18\n', 'ci/sub/c.yml': 'c:\n  image: node:20\n' };
  it('local wildcard * stays in one directory', () => {
    const f = pipe({ '.gitlab-ci.yml': "include:\n  - local: 'ci/*.yml'\n", ...ci });
    expect(rows(f)).toEqual([['ci/a.yml', 'node', '16', 1], ['ci/b.yml', 'node', '18', 1]]);
  });
  it('local wildcard ** recurses', () => {
    const f = pipe({ '.gitlab-ci.yml': "include:\n  - local: '**/*.yml'\n", ...ci });
    expect(rows(f)).toEqual([['ci/a.yml', 'node', '16', 1], ['ci/b.yml', 'node', '18', 1], ['ci/sub/c.yml', 'node', '20', 1]]);
  });
  it('project, remote, template, component and bare URLs are hints', () => {
    const f = pipe({ '.gitlab-ci.yml': [
      'include:', '  - project: grp/repo', '    file: x.yml', '  - remote: https://example.com/r.yml', '  - template: Auto-DevOps.gitlab-ci.yml',
      '  - component: gitlab.com/grp/comp@1.0', '  - https://example.com/bare.yml'].join('\n') });
    expect(f.map(x => [x.name, x.rawVersion, x.range.start.line, x.source])).toEqual([
      ['gitlab include', 'grp/repo', 1, 'ci'], ['gitlab include', 'https://example.com/r.yml', 3, 'ci'], ['gitlab include', 'Auto-DevOps.gitlab-ci.yml', 4, 'ci'],
      ['gitlab include', 'gitlab.com/grp/comp@1.0', 5, 'ci'], ['gitlab include', 'https://example.com/bare.yml', 6, 'ci']]);
    expect(f[0]!.context).toBe('unresolved include project grp/repo x.yml; images defined there are not scanned');
    expect(f[4]!.context).toBe('unresolved include remote https://example.com/bare.yml; images defined there are not scanned');
  });
  it('spec inputs defaults substitute, include inputs override', () => {
    const db = 'spec:\n  inputs:\n    pg:\n      default: "14"\n---\ndb:\n  image: postgres:$[[ inputs.pg ]]\n';
    expect(rows(pipe({ '.gitlab-ci.yml': 'include:\n  - local: ci/db.yml\n', 'ci/db.yml': db }))).toEqual([['ci/db.yml', 'postgres', '14', 6]]);
    expect(rows(pipe({ '.gitlab-ci.yml': 'include:\n  - local: ci/db.yml\n    inputs:\n      pg: "16"\n', 'ci/db.yml': db }))).toEqual([['ci/db.yml', 'postgres', '16', 6]]);
    expect(rows(pipe({ '.gitlab-ci.yml': 'include:\n  - local: ci/db.yml\n    with:\n      inputs:\n        pg: "15"\n', 'ci/db.yml': db }))).toEqual([['ci/db.yml', 'postgres', '15', 6]]);
  });
  it('later job definitions override earlier ones; root wins over includes', () => {
    const f = pipe({ '.gitlab-ci.yml': 'include: ci/a.yml\nj:\n  variables:\n    V: "15"\n', 'ci/a.yml': 'j:\n  image: postgres:$V\n  variables:\n    V: "12"\n' });
    expect(rows(f)).toEqual([['ci/a.yml', 'postgres', '15', 1]]);
  });
  it('a .gitlab/ci file included from the root is not scanned again on its own', () => {
    const files = { '.gitlab-ci.yml': 'include:\n  - local: /.gitlab/ci/build.yml\n', '.gitlab/ci/build.yml': 'build:\n  image: node:16\n' };
    expect(rows(pipe(files))).toEqual([['.gitlab/ci/build.yml', 'node', '16', 1]]);
    expect(pipe(files, [], '.gitlab/ci/build.yml')).toEqual([]);
  });
  it('a .gitlab/ci file nobody includes is scanned on its own', () => {
    const files = { '.gitlab-ci.yml': 'j:\n  image: alpine:3.18\n', '.gitlab/ci/x.yml': 'x:\n  image: node:16\n' };
    expect(rows(pipe(files, [], '.gitlab/ci/x.yml'))).toEqual([['.gitlab/ci/x.yml', 'node', '16', 1]]);
  });
  it('includes escaping the repository are refused with a warning', () => {
    const w: string[] = [];
    const f = pipe({ '.gitlab-ci.yml': 'include:\n  - local: ../../x.yml\n', '../../x.yml': 'x:\n  image: node:16\n' }, w);
    expect(f).toEqual([]);
    expect(w).toEqual(['.gitlab-ci.yml: include ../../x.yml resolves outside the repository; not scanned']);
  });
  it('wildcard includes escaping the repository are refused with a warning', () => {
    const w: string[] = [];
    expect(pipe({ '.gitlab-ci.yml': "include:\n  - local: '../*.yml'\n" }, w)).toEqual([]);
    expect(w).toEqual(['.gitlab-ci.yml: include ../*.yml resolves outside the repository; not scanned']);
  });
  it('wildcard and plain includes of the same file load it once', () => {
    const f = pipe({ '.gitlab-ci.yml': "include:\n  - local: ci/a.yml\n  - local: 'ci/../ci/*.yml'\n  - local: ci/../ci/a.yml\n", 'ci/a.yml': 'a:\n  image: node:16\n' });
    expect(rows(f)).toEqual([['ci/a.yml', 'node', '16', 1]]);
  });
  it('a parse error in an included file is a warning; the rest is scanned', () => {
    const w: string[] = [];
    const f = pipe({ '.gitlab-ci.yml': 'include: ci/bad.yml\nj:\n  image: node:16\n', 'ci/bad.yml': 'a: [unclosed\n' }, w);
    expect(rows(f)).toEqual([['.gitlab-ci.yml', 'node', '16', 2]]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/^ci\/bad\.yml: /);
  });
  const tpl = 'spec:\n  inputs:\n    job:\n    img:\n---\n"$[[ inputs.job ]]":\n  image: $[[ inputs.img ]]\n  script: [x]\n';
  it('includes one template twice with different inputs', () => {
    const root = 'include:\n  - local: tpl.yml\n    inputs: { job: a, img: "node:14" }\n  - local: tpl.yml\n    inputs: { job: b, img: "python:3.7" }\n';
    expect(run('.gitlab-ci.yml', root, { 'tpl.yml': tpl }).map((f) => `${f.name} ${f.version}`).sort()).toEqual(['node 14', 'python 3.7']);
  });
  it('identical inputs (and inputs: {} vs none) load once', () => {
    const plain = 'job:\n  image: node:14\n  script: [x]\n';
    const root = 'include:\n  - local: p.yml\n  - local: p.yml\n    inputs: {}\n';
    expect(run('.gitlab-ci.yml', root, { 'p.yml': plain })).toHaveLength(1);
  });
  it('a self-include still terminates', () => {
    const warnings: string[] = [];
    const f = run('.gitlab-ci.yml', 'include:\n  - local: .gitlab-ci.yml\njob:\n  image: node:14\n  script: [x]\n', {}, warnings);
    expect(f).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});

it('parses each include once across root and include detection', () => {
  const files: Record<string, string> = {
    '.gitlab-ci.yml': 'include:\n  - local: .gitlab/ci/a.yml\n  - local: .gitlab/ci/b.yml\n',
    '.gitlab/ci/a.yml': 'a:\n  image: node:18\n',
    '.gitlab/ci/b.yml': 'b:\n  image: python:3.9\n',
  };
  const reads = new Map<string, number>();
  const ctx = {
    readFile: (p: string) => { reads.set(p, (reads.get(p) ?? 0) + 1); return files[p]; },
    listDir: listDir(files),
    warn: () => {},
  };
  const det = allDetectors.find(d => d.id === 'gitlab-ci')!;
  const at = (path: string) => det.detect({ path, text: files[path]! }, ctx);
  expect(at('.gitlab/ci/a.yml')).toEqual([]);
  expect(at('.gitlab-ci.yml').length).toBeGreaterThan(0);
  expect(at('.gitlab/ci/b.yml')).toEqual([]);
  expect(reads.get('.gitlab/ci/a.yml')).toBe(1);
  expect(reads.get('.gitlab/ci/b.yml')).toBe(1);
});
it('yaml-images skips .gitlab-ci.yml files', () => {
  const f = run('deploy/.gitlab-ci.yml', 'j:\n  image: node:16\n');
  expect(f.map(x => x.detector)).toEqual(['gitlab-ci']);
});
