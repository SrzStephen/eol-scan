import YAML from 'yaml';
import type { Detector, DetectContext, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { parseYamlDoc, scalarRange } from './util/yaml.js';
import { substitute, text } from './yaml-images.js';

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

function vars(node: unknown, into: Map<string, string>): Map<string, string> {
  const m = new Map(into);
  if (YAML.isMap(node)) {
    for (const p of node.items) {
      const k = text(p.key);
      // `VAR: { value: "x" }` is the long form.
      const v = YAML.isMap(p.value) ? text(p.value.get('value', true)) : text(p.value);
      if (k !== undefined && v !== undefined) m.set(k, v);
    }
  }
  return m;
}

/** An image or service entry: a string, or a mapping with `name`. */
function ref(src: string, node: unknown, env: Map<string, string>, file: string, prefix: string): Finding[] {
  const scalar = YAML.isMap(node) ? node.get('name', true) : node;
  const raw = text(scalar);
  if (raw === undefined || !YAML.isScalar(scalar)) return [];
  return imageFindings(substitute(raw, env), { file, range: scalarRange(src, scalar) }, prefix, 'gitlab-ci');
}

function includes(node: unknown): string[] {
  const items = YAML.isSeq(node) ? node.items : [node];
  const out: string[] = [];
  for (const it of items) {
    const p = YAML.isMap(it) ? text(it.get('local', true)) : text(it);
    if (p) out.push(p.replace(/^\/+/, ''));
  }
  return out;
}

function scanFile(path: string, src: string, ctx: DetectContext, visited: Set<string>): Finding[] {
  visited.add(path);
  const out: Finding[] = [];
  const b = base(path);
  const incs: string[] = [];
  for (const doc of parseYamlDoc(src)) {
    const root = doc.contents;
    if (!YAML.isMap(root)) continue;
    const top = vars(root.get('variables', true), new Map());
    const section = (owner: YAML.YAMLMap, label: string, env: Map<string, string>): void => {
      const image = owner.get('image', true);
      if (image !== undefined) out.push(...ref(src, image, env, path, `${label} image`));
      const services = owner.get('services', true);
      if (YAML.isSeq(services)) for (const s of services.items) out.push(...ref(src, s, env, path, `${label} service`));
    };
    for (const p of root.items) {
      const key = text(p.key);
      if (key === undefined) continue;
      if (key === 'include') { incs.push(...includes(p.value)); continue; }
      if (key === 'variables' || !YAML.isMap(p.value) && key !== 'image') continue;
      if (key === 'image') { out.push(...ref(src, p.value, top, path, `${b} image`)); continue; }
      if (!YAML.isMap(p.value)) continue;
      if (key === 'default') section(p.value, `${b} default`, top);
      else section(p.value, `${b} job "${key}"`, vars(p.value.get('variables', true), top));
    }
  }
  for (const inc of incs) {
    if (visited.has(inc)) continue;
    const t = ctx.readFile(inc);
    if (t === undefined) continue;
    try { out.push(...scanFile(inc, t, ctx, visited)); } catch { /* an unparseable include is skipped */ }
  }
  return out;
}

const gitlabCi: Detector = {
  id: 'gitlab-ci',
  globs: ['**/.gitlab-ci.yml', '**/.gitlab-ci.yaml', '**/.gitlab/ci/**/*.y?(a)ml'],
  examples: ['.gitlab-ci.yml', '.gitlab-ci.yaml', '.gitlab/ci/build.yml', 'sub/.gitlab-ci.yml'],
  detect: (file, ctx) => scanFile(file.path, file.text, ctx, new Set()),
};

export const gitlabCiDetectors: Detector[] = [gitlabCi];
