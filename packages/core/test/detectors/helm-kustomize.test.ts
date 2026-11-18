import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));

it('Chart.yaml dependency maps chart version to a product cycle source', () => {
  const f = run('charts/x/Chart.yaml', 'apiVersion: v2\nname: x\nversion: 0.1.0\ndependencies:\n  - name: cert-manager\n    version: v1.12.0\n    repository: https://charts.jetstack.io\n  - name: unknown-chart\n    version: 1.0.0\n');
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ detector: 'helm-chart', ecosystem: 'runtime', product: 'cert-manager', version: '1.12.0', rawVersion: 'v1.12.0', range: { start: { line: 5 } } });
});
it('Chart.yaml ranges and non-numeric versions yield nothing', () => {
  expect(run('Chart.yaml', 'dependencies:\n  - name: cert-manager\n    version: "*"\n')).toEqual([]);
  expect(run('Chart.yaml', 'dependencies:\n  - name: cert-manager\n    version: "~1.12.0"\n')).toEqual([]);
});
it('Chart.yaml version ranges are skipped; exact and v-prefixed versions are kept', () => {
  const dep = (v: string) => run('Chart.yaml', `dependencies:\n  - name: cert-manager\n    version: "${v}"\n`);
  for (const v of ['~1.11', '^1.11', '>=1.2']) expect(dep(v)).toEqual([]);
  expect(dep('1.11.0')[0]).toMatchObject({ product: 'cert-manager', version: '1.11.0' });
  expect(dep('v1.11.0')[0]).toMatchObject({ product: 'cert-manager', version: '1.11.0' });
});
it('kustomization helmCharts and images', () => {
  const t = 'helmCharts:\n  - name: cert-manager\n    version: v1.12.0\nimages:\n  - name: app\n    newName: registry.example.com/app\n    newTag: "2.1"\n  - name: nginx\n    newTag: 1.20\n  - name: skip\n';
  const f = run('overlays/prod/kustomization.yaml', t);
  expect(f.map(x => [x.detector, x.product ?? x.name, x.version, x.range.start.line])).toEqual([
    ['kustomize', 'cert-manager', '1.12.0', 2], ['kustomize', 'registry.example.com/app', '2.1', 6], ['kustomize', 'nginx', '1.20', 8]]);
});
it('kustomization globs', () => {
  for (const p of ['kustomization.yaml', 'kustomization.yml', 'a/b/kustomization.yaml'])
    expect(allDetectors.some(d => d.id === 'kustomize' && picomatch.isMatch(p, d.globs, { dot: true })), p).toBe(true);
});
