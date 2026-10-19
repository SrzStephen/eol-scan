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
