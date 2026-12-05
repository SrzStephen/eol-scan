import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { buildCatalog } from '../../src/catalog.js';
import { DEFAULT_CONFIG } from '../../src/config/load.js';
import { allDetectors } from '../../src/detectors/index.js';
import { scan } from '../../src/engine/scan.js';
import { scanFiles } from './scan-helper.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true }))
    .flatMap(d => d.detect({ path, text }, { readFile: p => files[p] }));

it('compose services image with .env substitution', () => {
  const f = run('docker-compose.yml', 'services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n  cache:\n    image: "redis:6.2"\n  app:\n    build: .\n', { '.env': 'PG_VERSION=14\n' });
  expect(f.map(x => [x.name, x.version, x.range.start.line, x.context])).toEqual([
    ['postgres', '14', 2, 'docker-compose.yml image postgres:14'], ['redis', '6.2', 4, 'docker-compose.yml image redis:6.2']]);
});
it('compose default value used when .env lacks var', () => {
  const text = 'services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n';
  for (const files of [{}, { '.env': 'OTHER=1\n' }]) {
    const f = run('docker-compose.yml', text, files);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ name: 'postgres', version: '13', range: { start: { line: 2 } } });
  }
});
it('compose unresolved variable leaves version undefined', () => {
  const [f] = run('docker-compose.yml', 'services:\n  db:\n    image: postgres:${PG_VERSION}\n');
  expect(f).toMatchObject({ name: 'postgres' });
  expect(f!.version).toBeUndefined();
});
it('k8s multi-doc manifest: containers and initContainers', () => {
  const t = 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - name: a\n      image: nginx:1.20\n---\nkind: Deployment\nspec:\n  template:\n    spec:\n      initContainers:\n        - image: busybox:1.36\n';
  expect(run('k8s/app.yaml', t).map(x => [x.name, x.version, x.range.start.line])).toEqual([['nginx', '1.20', 5], ['busybox', '1.36', 12]]);
});
it('helm values: image.repository + image.tag', () => {
  const f = run('charts/app/values.yaml', 'image:\n  repository: bitnami/postgresql\n  tag: "13.11.0"\n');
  expect(f[0]).toMatchObject({ name: 'bitnami/postgresql', version: '13.11.0', range: { start: { line: 2 } } }); // anchored on tag
});
it('include globs extend yaml-images (through the scan entry point)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eol-include-'));
  mkdirSync(dirname(join(root, 'ops/svc.yml')), { recursive: true });
  writeFileSync(join(root, 'ops/svc.yml'), 'spec:\n  image: nginx:1.20\n');
  const catalog = buildCatalog({ result: [] } as never);
  const without = await scan({ root, config: DEFAULT_CONFIG, catalog, today: '2026-10-19' });
  expect(without.items).toEqual([]);
  const withInc = await scan({ root, config: { ...DEFAULT_CONFIG, include: ['ops/*.yml'] }, catalog, today: '2026-10-19' });
  expect(withInc.errors).toEqual([]);
  expect(withInc.items.map(i => [i.file, i.name, i.rawVersion, i.range.start.line])).toEqual([['ops/svc.yml', 'nginx', '1.20', 1]]);
});
it('invalid YAML throws (engine isolates it)', () => expect(() => run('docker-compose.yml', 'services: [\n')).toThrow());
it('detector globs and examples', () => {
  for (const p of ['values.yaml', 'a/values-prod.yml', 'k8s/x.yaml', 'charts/app/templates/d.yml'])
    expect(allDetectors.some(d => d.id === 'yaml-images' && picomatch.isMatch(p, d.globs, { dot: true })), p).toBe(true);
  expect(allDetectors.some(d => d.id === 'yaml-images' && picomatch.isMatch('src/config.yml', d.globs, { dot: true }))).toBe(false);
});
it('compose file under a k8s-style dir is handled by compose only', () => {
  const f = run('deploy/docker-compose.prod.yml', 'services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n', { 'deploy/.env': 'PG_VERSION=14\n' });
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ detector: 'compose', name: 'postgres', version: '14', range: { start: { line: 2 } } });
});
it('non-compose file under deploy/ is still scanned by yaml-images', () => {
  const f = run('deploy/app.yaml', 'spec:\n  image: nginx:1.20\n');
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ detector: 'yaml-images', name: 'nginx', version: '1.20' });
});
it('helm chart templates are not scanned and raise no error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eol-helm-'));
  mkdirSync(join(root, 'charts/x/templates'), { recursive: true });
  writeFileSync(join(root, 'charts/x/Chart.yaml'), 'apiVersion: v2\nname: x\nversion: 0.1.0\n');
  writeFileSync(join(root, 'charts/x/templates/deploy.yaml'), '{{- if .Values.enabled }}\nspec:\n  image: nginx:1.20\n{{- end }}\n');
  const catalog = buildCatalog({ result: [] } as never);
  const r = await scan({ root, config: DEFAULT_CONFIG, catalog, today: '2026-10-19' });
  expect(r.errors).toEqual([]);
  expect(r.items).toEqual([]);
});
it('chart template with valid YAML is skipped only under a Chart.yaml directory', () => {
  const t = 'spec:\n  image: nginx:1.20\n';
  expect(run('charts/x/templates/d.yaml', t, { 'charts/x/Chart.yaml': 'name: x\n' })).toEqual([]);
  expect(run('charts/x/templates/d.yaml', t)).toHaveLength(1);
});
it('image strings with template expressions yield no finding', () => {
  expect(run('k8s/a.yaml', 'spec:\n  image: "{{ .Values.image }}"\n  other:\n    image: "{{ .Values.repo }}:1.2"\n')).toEqual([]);
  expect(run('charts/x/values.yaml', 'image:\n  repository: "{{ .Values.r }}"\n  tag: "1.2"\n')).toEqual([]);
});
it('a root Chart.yaml marks templates/ as Go templates', async () => {
  const files = { 'Chart.yaml': 'apiVersion: v2\nname: x\nversion: 1.0.0\n', 'templates/deployment.yaml': '{{- if .Values.on }}\nimage: node:14\n{{- end }}\n' };
  expect(run('templates/deployment.yaml', files['templates/deployment.yaml'], { 'Chart.yaml': files['Chart.yaml'] })).toEqual([]);
  const r = await scanFiles(files, { include: ['templates/*.yaml'] });
  expect(r.errors).toEqual([]);
  expect(r.items.filter(i => i.product === 'nodejs')).toEqual([]);
});
