import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true }))
    .flatMap(d => d.detect({ path, text }, { readFile: p => files[p] }));

const wf = [
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-20.04',
  '    strategy:',
  '      matrix:',
  '        node: [16, 20]',
  '        os: [ubuntu-22.04, windows-2019]',
  '    steps:',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: ${{ matrix.node }}',
  '      - uses: actions/setup-python@v5',
  '        with:',
  "          python-version: '3.8'",
  '  build:',
  '    runs-on: ${{ matrix.os }}',
  '  other:',
  '    runs-on: [self-hosted, linux]',
  '  latest:',
  '    runs-on: ubuntu-latest',
].join('\n');

it('runners, matrix expansion and setup-* versions', () => {
  const found = run('.github/workflows/ci.yml', wf);
  expect(found.map(f => [f.product, f.version, f.range.start.line])).toEqual([
    ['github-actions-runner-images', 'ubuntu-20.04', 2],
    ['nodejs', '16', 5], ['nodejs', '20', 5],
    ['python', '3.8', 13],
    ['github-actions-runner-images', 'ubuntu-22.04', 6], ['github-actions-runner-images', 'windows-2019', 6]]);
  expect(found.every(f => f.source === 'ci' && f.detector === 'github-actions')).toBe(true);
  expect(found.some(f => f.range.start.line === 10)).toBe(false);
});

it('ubuntu-latest and self-hosted produce no findings', () => {
  const text = ['jobs:', '  other:', '    runs-on: [self-hosted, linux]', '  latest:', '    runs-on: ubuntu-latest'].join('\n');
  expect(run('.github/workflows/ci.yml', text)).toEqual([]);
});

it('setup-java distribution maps vendor', () => {
  expect(run('.github/workflows/j.yml', 'jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          distribution: corretto\n          java-version: 11\n').find(f => f.product !== 'github-actions-runner-images')).toMatchObject({ product: 'amazon-corretto', version: '11' });
});

it('setup-java defaults to temurin', () => {
  expect(run('.github/workflows/j.yml', 'jobs:\n  a:\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          java-version: 17\n')).toMatchObject([{ product: 'eclipse-temurin', version: '17' }]);
});

it.each([
  ['setup-go', 'go-version', "'1.21'", 'go', '1.21'],
  ['setup-dotnet', 'dotnet-version', "'6.0.x'", 'dotnet', '6.0'],
])('%s', (action, key, v, product, version) => {
  const text = `jobs:\n  a:\n    steps:\n      - uses: actions/${action}@v4\n        with:\n          ${key}: ${v}\n`;
  expect(run('.github/workflows/x.yaml', text)).toMatchObject([{ product, version, source: 'ci' }]);
});

it('node-version-file is skipped (the version file detector covers it)', () => {
  const text = 'jobs:\n  a:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version-file: .nvmrc\n';
  expect(run('.github/workflows/x.yml', text)).toEqual([]);
});

it('matrix include entries are expanded', () => {
  const text = ['jobs:', '  a:', '    strategy:', '      matrix:', '        include:', '          - py: "3.9"', '    steps:', '      - uses: actions/setup-python@v5', '        with:', '          python-version: ${{ matrix.py }}'].join('\n');
  expect(run('.github/workflows/x.yml', text).map(f => [f.product, f.version, f.range.start.line])).toEqual([['python', '3.9', 5]]);
});

it.each([
  ['liberica', 'bellsoft-liberica'], ['sapmachine', 'sapmachine'], ['semeru', 'ibm-semeru-runtime'], ['microsoft', 'microsoft-build-of-openjdk'],
  ['oracle', 'oracle-jdk'], ['graalvm', 'graalvm-ce'], ['dragonwell', 'alibaba-dragonwell'], ['zulu', 'azul-zulu'],
])('setup-java distribution %s -> %s', (dist, product) => {
  const t = `jobs:\n  a:\n    steps:\n      - uses: actions/setup-java@v4\n        with:\n          distribution: ${dist}\n          java-version: 21\n`;
  expect(run('.github/workflows/j.yml', t)).toMatchObject([{ product, version: '21' }]);
});

it.each([
  ['ubuntu-24.04-arm', 'ubuntu-24.04-arm64'],
  ['windows-11-arm', 'windows-11-arm64'],
  ['macos-14-xlarge', 'macos-14-arm64'],
  ['macos-15-large', 'macos-15'],
  ['macos-15-intel', 'macos-15'],
  ['ubuntu-slim', 'ubuntu-slim'],
  ['windows-2019', 'windows-2019'],
])('runner label %s normalises to %s, rawVersion keeps the label', (label, version) => {
  const found = run('.github/workflows/r.yml', `jobs:\n  a:\n    runs-on: ${label}\n`);
  expect(found).toMatchObject([{ product: 'github-actions-runner-images', version, rawVersion: label }]);
});

it.each(['ubuntu-latest', 'macos-latest', 'windows-latest'])('%s is skipped', label => {
  expect(run('.github/workflows/r.yml', `jobs:\n  a:\n    runs-on: ${label}\n`)).toEqual([]);
});
