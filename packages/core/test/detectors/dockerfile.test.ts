import picomatch from 'picomatch';
import { expect, it } from 'vitest';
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
