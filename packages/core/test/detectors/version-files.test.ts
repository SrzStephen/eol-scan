import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) => allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));
it.each([
  ['.nvmrc', 'v18.19.0\n', 'nodejs', '18.19.0', '.nvmrc v18.19.0'],
  ['.nvmrc', 'lts/iron\n', 'nodejs', '20', '.nvmrc lts/iron'],
  ['.node-version', '20\n', 'nodejs', '20', '.node-version 20'],
  ['.python-version', '3.8.18\n', 'python', '3.8.18', '.python-version 3.8.18'],
  ['.ruby-version', 'ruby-3.1.4\n', 'ruby', '3.1.4', '.ruby-version ruby-3.1.4'],
  ['.java-version', '17\n', 'eclipse-temurin', '17', '.java-version 17'],
  ['rust-toolchain', '1.70.0\n', 'rust', '1.70.0', 'rust-toolchain 1.70.0'],
  ['rust-toolchain.toml', '[toolchain]\nchannel = "1.70"\n', 'rust', '1.70', 'rust-toolchain.toml channel 1.70'],
  ['global.json', '{ "sdk": { "version": "6.0.400" } }', 'dotnet', '6.0.400', 'global.json sdk.version 6.0.400'],
  ['go.mod', 'module x\n\ngo 1.21\n', 'go', '1.21', 'go.mod go 1.21'],
])('%s', (path, text, product, version, context) => {
  expect(run(path, text)).toEqual([expect.objectContaining({ product, version, context, source: 'versionfile', ecosystem: 'runtime' })]);
});
it('.tool-versions emits one finding per tool with exact ranges', () => {
  const f = run('.tool-versions', 'nodejs 18.19.0\npython 3.8.18 3.12.1\nterraform 1.5.7\n');
  expect(f.map(x => [x.product, x.version, x.range.start.line, x.range.start.character])).toEqual([
    ['nodejs', '18.19.0', 0, 7], ['python', '3.8.18', 1, 7], ['terraform', '1.5.7', 2, 10]]);
});
it('unknown tool is optional with no product', () => {
  const [f] = run('.tool-versions', 'foo 1.2\n');
  expect(f).toMatchObject({ name: 'foo', optional: true });
  expect(f!.product).toBeUndefined();
});
it('mise.toml [tools]', () => expect(run('mise.toml', '[tools]\nnode = "20"\npython = ["3.11", "3.12"]\n').map(x => [x.product, x.version])).toEqual([['nodejs', '20'], ['python', '3.11']]));
it('.sdkmanrc vendor suffix maps product', () => expect(run('.sdkmanrc', 'java=17.0.9-tem\n')[0]).toMatchObject({ product: 'eclipse-temurin', version: '17.0.9' }));
it('go.mod toolchain line also emitted', () => expect(run('go.mod', 'module x\ngo 1.21\ntoolchain go1.22.3\n').map(x => x.version)).toEqual(['1.21', '1.22.3']));
it('rust channels stable/nightly/beta emit nothing', () => {
  expect(run('rust-toolchain', 'stable\n')).toEqual([]);
  expect(run('rust-toolchain.toml', '[toolchain]\nchannel = "nightly"\n')).toEqual([]);
});
it('version-files CRLF', () => {
  const [f] = run('.python-version', '3.8.18\r\n');
  expect(f!.range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 6 } });
  const [g] = run('go.mod', 'module x\r\n\r\ngo 1.21\r\n');
  expect(g!.range).toEqual({ start: { line: 2, character: 3 }, end: { line: 2, character: 7 } });
});
it('nested path matches', () => expect(run('apps/web/.nvmrc', '20\n')).toHaveLength(1));
it('comments and blanks ignored', () => expect(run('.tool-versions', '# pinned\n\nnodejs 20\n')).toHaveLength(1));

it.each([
  ['kotlin', 'kotlin', '1.9.22'], ['scala', 'scala', '3.3.1'], ['elixir', 'elixir', '1.14.5'], ['erlang', 'erlang', '26.1.2'],
  ['perl', 'perl', '5.38.2'], ['powershell', 'powershell', '7.4.0'], ['gradle', 'gradle', '8.5'], ['maven', 'apache-maven', '3.9.6'],
  ['bazel', 'bazel', '7.0.2'], ['pnpm', 'pnpm', '8.15.0'], ['yarn', 'yarn', '1.22.19'], ['terraform', 'terraform', '1.5.7'],
  ['opentofu', 'opentofu', '1.6.2'], ['lua', 'lua', '5.4.6'], ['julia', 'julia', '1.10.0'], ['ghc', 'ghc', '9.8.1'], ['gleam', 'gleam', '1'], ['ansible', 'ansible', '9.1.0'],
])('.tool-versions %s -> %s', (tool, product, version) => {
  expect(run('.tool-versions', `${tool} ${version}\n`)).toEqual([expect.objectContaining({ product, version })]);
});
it('mise.toml maps the new tools', () => {
  expect(run('mise.toml', '[tools]\nkotlin = "1.9"\nmaven = "3.9.6"\nbazel = "7"\n').map(x => [x.product, x.version])).toEqual([['kotlin', '1.9'], ['apache-maven', '3.9.6'], ['bazel', '7']]);
});

it.each([
  ['17.0.9-librca', 'bellsoft-liberica'], ['17.0.9-sapmchn', 'sapmachine'], ['17.0.9-sem', 'ibm-semeru-runtime'], ['17.0.9-ms', 'microsoft-build-of-openjdk'],
  ['17.0.9-oracle', 'oracle-jdk'], ['21.0.1-graalce', 'graalvm-ce'], ['17.0.9-albba', 'alibaba-dragonwell'],
])('.sdkmanrc %s -> %s', (v, product) => expect(run('.sdkmanrc', `java=${v}\n`)[0]).toMatchObject({ product, version: v.split('-')[0] }));
it.each([
  ['liberica', 'bellsoft-liberica'], ['sapmachine', 'sapmachine'], ['semeru', 'ibm-semeru-runtime'], ['microsoft', 'microsoft-build-of-openjdk'],
  ['oracle', 'oracle-jdk'], ['graalvm', 'graalvm-ce'], ['dragonwell', 'alibaba-dragonwell'],
])('.tool-versions java %s-21.0.1 -> %s', (vendor, product) => expect(run('.tool-versions', `java ${vendor}-21.0.1\n`)[0]).toMatchObject({ product, version: '21.0.1' }));
it('mise.toml maps lua, julia, ghc, gleam', () => {
  expect(run('mise.toml', '[tools]\nlua = "5.4"\njulia = "1.10"\nghc = "9.8"\ngleam = "1"\n').map(x => x.product)).toEqual(['lua', 'julia', 'ghc', 'gleam']);
});
