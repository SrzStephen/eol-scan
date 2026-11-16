import YAML from 'yaml';
import aliasData from '../aliases.json' with { type: 'json' };
import type { Detector, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { parseYamlDoc, scalarRange } from './util/yaml.js';
import { text } from './yaml-images.js';

const helmProducts: Record<string, string> = aliasData.helm;
const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** A chart reference (name + version scalar) as a product finding; ranges and non-numeric versions are skipped. */
function chartFinding(detector: string, file: { path: string; text: string }, item: unknown, what: string): Finding[] {
  if (!YAML.isMap(item)) return [];
  const name = text(item.get('name', true));
  const verNode = item.get('version', true);
  const raw = text(verNode);
  const product = name ? helmProducts[name] : undefined;
  if (!product || raw === undefined || !YAML.isScalar(verNode)) return [];
  const version = /^[v^~=]*(\d+(?:\.\d+)*)$/.exec(raw.trim())?.[1];
  if (!version) return [];
  return [{
    detector, ecosystem: 'runtime', name: product, product, version, rawVersion: raw, source: 'iac',
    file: file.path, range: scalarRange(file.text, verNode), context: `${base(file.path)} ${what} ${name} ${raw}`,
  }];
}

const seqItems = (map: unknown, key: string): unknown[] => {
  const s = YAML.isMap(map) ? map.get(key, true) : undefined;
  return YAML.isSeq(s) ? s.items : [];
};

const helmChart: Detector = {
  id: 'helm-chart',
  globs: ['**/Chart.y?(a)ml'],
  examples: ['Chart.yaml', 'charts/app/Chart.yaml', 'deploy/Chart.yml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of parseYamlDoc(file.text)) {
      for (const dep of seqItems(doc.contents, 'dependencies')) out.push(...chartFinding('helm-chart', file, dep, 'chart dependency'));
    }
    return out;
  },
};

const kustomize: Detector = {
  id: 'kustomize',
  globs: ['**/kustomization.y?(a)ml'],
  examples: ['kustomization.yaml', 'overlays/prod/kustomization.yaml', 'base/kustomization.yml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of parseYamlDoc(file.text)) {
      for (const chart of seqItems(doc.contents, 'helmCharts')) out.push(...chartFinding('kustomize', file, chart, 'helm chart'));
      for (const img of seqItems(doc.contents, 'images')) {
        if (!YAML.isMap(img)) continue;
        const tagNode = img.get('newTag', true);
        const tag = text(tagNode);
        const name = text(img.get('newName', true)) ?? text(img.get('name', true));
        if (!name || !tag || !YAML.isScalar(tagNode) || `${name}${tag}`.includes('{{')) continue;
        out.push(...imageFindings(`${name}:${tag}`, { file: file.path, range: scalarRange(file.text, tagNode) }, `${base(file.path)} image`, 'kustomize'));
      }
    }
    return out;
  },
};

export const helmKustomizeDetectors: Detector[] = [helmChart, kustomize];
