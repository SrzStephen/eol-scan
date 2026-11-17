import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));

it('devcontainer image (JSONC with comments)', () => {
  expect(run('.devcontainer/devcontainer.json', '{\n  // base\n  "image": "mcr.microsoft.com/devcontainers/python:3.8",\n}\n')[0])
    .toMatchObject({ version: '3.8', range: { start: { line: 2 } } });
});
it('devcontainer globs', () => {
  for (const p of ['.devcontainer/devcontainer.json', '.devcontainer.json', 'x/.devcontainer/py/devcontainer.json'])
    expect(run(p, '{"image":"python:3.9"}').map(f => f.version), p).toEqual(['3.9']);
});
it('base image with ubuntu codename yields a base-OS finding', () => {
  const f = run('.devcontainer.json', '{"image": "mcr.microsoft.com/devcontainers/base:jammy"}');
  expect(f.map(x => [x.name, x.version])).toContainEqual(['ubuntu', 'jammy']);
});
it('no image key yields nothing', () => expect(run('.devcontainer.json', '{"build": {"dockerfile": "Dockerfile"}}')).toEqual([]));
it('features map to runtime products by feature name', () => {
  const t = '{"features": {"ghcr.io/devcontainers/features/node:1": {"version": "18"}, "ghcr.io/devcontainers/features/python:1": {"version": "3.9"}, "ghcr.io/devcontainers/features/go:1": "1.20", "ghcr.io/devcontainers/features/git:1": {}, "ghcr.io/devcontainers/features/node:2": {"version": "lts"}}}';
  const f = run('.devcontainer/devcontainer.json', t);
  expect(f.map(x => [x.product, x.version, x.ecosystem])).toEqual([['nodejs', '18', 'runtime'], ['python', '3.9', 'runtime'], ['go', '1.20', 'runtime']]);
  expect(f[0]!.range.start.line).toBe(0);
});
it('java feature honours jdkDistro', () => {
  const f = run('.devcontainer.json', '{"features": {"ghcr.io/devcontainers/features/java:1": {"version": "17", "jdkDistro": "tem"}}}');
  expect(f.map(x => [x.product, x.version])).toEqual([['eclipse-temurin', '17']]);
});
it('java feature with an unknown jdkDistro is skipped, not reported as Microsoft OpenJDK', () => {
  expect(run('.devcontainer.json', '{"features": {"ghcr.io/devcontainers/features/java:1": {"version": "17", "jdkDistro": "open"}}}')).toEqual([]);
  const f = run('.devcontainer.json', '{"features": {"ghcr.io/devcontainers/features/java:1": {"version": "17"}}}');
  expect(f.map(x => x.product)).toEqual(['microsoft-build-of-openjdk']);
});
