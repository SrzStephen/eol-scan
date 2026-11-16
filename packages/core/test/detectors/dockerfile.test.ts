import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildCatalog } from '../../src/catalog.js';
import { matchCycle } from '../../src/matcher.js';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) => allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));

it('multi-stage: stage names, scratch and --platform', () => {
  const text = 'ARG NODE=18\nFROM --platform=$BUILDPLATFORM node:${NODE} AS deps\nFROM deps AS build\nFROM scratch\nFROM python:3.8-slim AS final\n';
  expect(run('Dockerfile', text).map(f => [f.name, f.version, f.range.start.line, f.context])).toEqual([
    ['node', '18', 1, 'Dockerfile FROM node:18'],
    ['python', '3.8', 4, 'Dockerfile FROM python:3.8-slim']]);
});
it('range covers the image reference only', () => expect(run('Dockerfile', 'FROM  python:3.8\n')[0]!.range).toEqual({ start: { line: 0, character: 6 }, end: { line: 0, character: 16 } }));
it('line continuations and lowercase from', () => expect(run('Dockerfile', 'from \\\n  node:16\n')[0]).toMatchObject({ version: '16', range: { start: { line: 1, character: 2 } } }));
it('ARG without default leaves image unrecognised', () => {
  const [f] = run('Dockerfile', 'ARG V\nFROM node:${V}\n');
  expect(f).toMatchObject({ name: 'node' });
  expect(f!.version).toBeUndefined();
});
it('Dockerfile.prod and api.Dockerfile are matched', () => {
  const d = allDetectors.find(x => x.id === 'dockerfile')!;
  for (const p of ['Dockerfile', 'a/b/Dockerfile', 'Dockerfile.prod', 'api.Dockerfile', 'Containerfile', 'Containerfile.dev'])
    expect(picomatch.isMatch(p, d.globs, { dot: true }), p).toBe(true);
  for (const p of ['README.md', 'src/index.ts', 'image.png'])
    expect(picomatch.isMatch(p, d.globs, { dot: true }), p).toBe(false);
});

const catalog = buildCatalog(JSON.parse(readFileSync(new URL('../fixtures/catalog.json', import.meta.url), 'utf8')));
const resolved = (image: string) => run('Dockerfile', `FROM ${image}\n`).map(f => {
  const product = catalog.resolve(f.ecosystem, f.name);
  return [product?.name, product && f.version ? matchCycle(product, f.version)?.name : undefined];
});
it.each([
  ['gitlab/gitlab-ce:19.5.5-ce.0', 'gitlab', '19.5'],
  ['gitlab/gitlab-ee:19.5.5-ee.0', 'gitlab', '19.5'],
  ['gitlab/gitlab-runner:alpine-v17.3.0', 'gitlab-runner', '17.3'],
  ['gitlab/gitlab-runner:v17.3.0', 'gitlab-runner', '17.3'],
  ['amazonlinux:2', 'amazon-linux', '2'],
  ['amazonlinux:2023', 'amazon-linux', '2023'],
  ['bellsoft/liberica-openjdk-debian:17.0.9', 'bellsoft-liberica', '17'],
  ['bellsoft/liberica-openjdk-alpine:21', 'bellsoft-liberica', '21'],
  ['bellsoft/liberica-runtime-container:jdk-21-glibc', 'bellsoft-liberica', '21'],
  ['sapmachine:17', 'sapmachine', '17'],
  ['ibm-semeru-runtimes:open-17-jdk', 'ibm-semeru-runtime', '17'],
  ['mcr.microsoft.com/openjdk/jdk:17-ubuntu', 'microsoft-build-of-openjdk', '17'],
  ['container-registry.oracle.com/java/openjdk:21', 'oracle-jdk', '21'],
  ['container-registry.oracle.com/java/jdk:17', 'oracle-jdk', '17'],
  ['ghcr.io/graalvm/graalvm-community:21', 'graalvm-ce', '21'],
  ['ghcr.io/graalvm/jdk-community:21', 'graalvm-ce', '21'],
  ['alibabadragonwell/dragonwell:17', 'alibaba-dragonwell', '17'],
])('image %s -> %s %s', (image, product, cycle) => expect(resolved(image)[0]).toEqual([product, cycle]));
it('gitlab-runner tags carry the numeric version ', () => {
  expect(run('Dockerfile', 'FROM gitlab/gitlab-runner:alpine-v17.3.0\n')[0]).toMatchObject({ name: 'gitlab/gitlab-runner', version: '17.3.0' });
  expect(run('Dockerfile', 'FROM gitlab/gitlab-runner:v17.3.0\n')[0]).toMatchObject({ version: '17.3.0' });
  expect(run('Dockerfile', 'FROM gitlab/gitlab-ee:19.5.5-ee.0\n')[0]).toMatchObject({ name: 'gitlab/gitlab-ee', version: '19.5.5' });
});
it('spec example gitlab-ee 19.5.5-ee.0 resolves to cycle 19.5', () => expect(resolved('gitlab/gitlab-ee:19.5.5-ee.0')[0]).toEqual(['gitlab', '19.5']));
