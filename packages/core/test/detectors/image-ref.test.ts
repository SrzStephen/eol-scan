import { expect, it } from 'vitest';
import { imageFindings, parseImageRef } from '../../src/detectors/image-ref.js';

const at = { file: 'Dockerfile', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };

it.each([
  ['python:3.8-slim-bookworm', { image: 'python', tag: '3.8-slim-bookworm', version: '3.8', osProduct: 'debian', osVersion: 'bookworm' }],
  ['node:18-alpine3.18', { image: 'node', version: '18', osProduct: 'alpine-linux', osVersion: '3.18' }],
  ['docker.io/library/postgres:13.4', { image: 'docker.io/library/postgres', version: '13.4' }],
  ['ubuntu:jammy', { image: 'ubuntu', version: 'jammy' }],
  ['node:lts', { image: 'node', version: 'lts' }],
  ['node', { image: 'node', version: 'latest' }],
  ['ghcr.io/org/app:1.2@sha256:abc', { image: 'ghcr.io/org/app', version: '1.2', digest: 'sha256:abc' }],
  ['mcr.microsoft.com/dotnet/aspnet:6.0', { image: 'mcr.microsoft.com/dotnet/aspnet', version: '6.0' }],
  ['localhost:5000/x:2', { image: 'localhost:5000/x', version: '2' }],
  ['python:latest', { version: 'latest' }],
  ['debian:bookworm', { image: 'debian', version: 'bookworm' }],
  ['python:3.11-slim', { version: '3.11' }],
  ['node:1.2.3-alpine3.18', { version: '1.2.3', osProduct: 'alpine-linux', osVersion: '3.18' }],
])('parseImageRef(%s)', (ref, exp) => expect(parseImageRef(ref)).toMatchObject(exp));

it('scratch and unresolved vars -> undefined', () => {
  expect(parseImageRef('scratch')).toBeUndefined();
  expect(parseImageRef('node:${V}')).toBeUndefined();
});

it('os codename yields second finding', () => {
  expect(imageFindings('python:3.8-slim-bookworm', at, 'Dockerfile FROM', 'dockerfile').map(f => [f.ecosystem, f.name, f.product, f.version])).toEqual([
    ['docker', 'python', undefined, '3.8'], ['runtime', 'debian', 'debian', 'bookworm']]);
  expect(imageFindings('python:3.8-slim-bookworm', at, 'Dockerfile FROM', 'dockerfile')[0]!.optional).toBe(true);
});

it('JDK tag segment yields eclipse-temurin finding', () => {
  expect(imageFindings('maven:3.8-eclipse-temurin-11', at, 'x', 'gitlab-ci').map(f => [f.name, f.version, f.optional ?? false])).toEqual([['maven', '3.8', true], ['eclipse-temurin', '11', false]]);
});

it('codename tag on a non-OS image derives the base-OS finding', () => {
  expect(imageFindings('node:bookworm-slim', at, 'x', 'dockerfile').map(f => [f.name, f.product, f.version])).toEqual([
    ['node', undefined, 'bookworm'], ['debian', 'debian', 'bookworm']]);
});
it('OS image with its own codename yields exactly one finding', () => {
  expect(imageFindings('ubuntu:jammy', at, 'x', 'dockerfile')).toHaveLength(1);
  expect(imageFindings('debian:bookworm-slim', at, 'x', 'dockerfile')).toHaveLength(1);
});
