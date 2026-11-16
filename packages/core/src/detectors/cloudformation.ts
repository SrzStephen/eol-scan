import picomatch from 'picomatch';
import YAML from 'yaml';
import { hasResource, matchResource, type Value } from '../iac/resources.js';
import type { Detector, Finding, SourceFile } from './types.js';
import { SAM_GLOBS } from './serverless-sam.js';
import { parseCfn } from './util/cfn.js';
import { scalarRange } from './util/yaml.js';

function at(map: unknown, path: string): YAML.Node | undefined {
  let cur: unknown = map;
  for (const seg of path.split('.')) {
    if (!YAML.isMap(cur)) return undefined;
    cur = cur.get(seg, true);
  }
  return YAML.isNode(cur) ? cur : undefined;
}

/** The parameter name a node refers to via `!Ref X`, `{ Ref: X }` or `{ "Ref": "X" }`, if it is one. */
function refName(node: YAML.Node): string | undefined {
  if (YAML.isScalar(node) && node.tag === '!Ref' && typeof node.value === 'string') return node.value.replace(/^\u0000cfn/, '');
  if (YAML.isMap(node) && node.items.length === 1) {
    const p = node.items[0]!;
    if (YAML.isScalar(p.key) && p.key.value === 'Ref' && YAML.isScalar(p.value) && typeof p.value.value === 'string') return p.value.value;
  }
  return undefined;
}

function scalarValue(file: SourceFile, node: YAML.Scalar): string | undefined {
  const v = node.value;
  if (typeof v === 'string') return v.startsWith('\u0000') || v.includes('${') ? undefined : v;
  if (typeof v === 'number' && node.range) return file.text.slice(node.range[0], node.range[1]); // keep `15.10` as written
  return undefined;
}

/** Values at a node: scalars, `!Ref` to a parameter Default, and (for lists) each scalar item. */
function valuesOf(file: SourceFile, params: YAML.Node | undefined, node: YAML.Node): Value[] {
  if (YAML.isSeq(node)) return node.items.flatMap((it) => (YAML.isNode(it) ? valuesOf(file, params, it) : []));
  const ref = refName(node);
  if (ref !== undefined) {
    const def = at(params, `${ref}.Default`);
    if (!def || !YAML.isScalar(def) || def.tag) return [];
    const text = scalarValue(file, def);
    return text === undefined || !node.range ? [] : [{ text, range: rangeOfNode(file, node), file: file.path, via: `Parameters.${ref}` }];
  }
  if (!YAML.isScalar(node) || node.tag) return [];
  const text = scalarValue(file, node);
  return text === undefined ? [] : [{ text, range: scalarRange(file.text, node), file: file.path }];
}

function rangeOfNode(file: SourceFile, node: YAML.Node): Value['range'] {
  const [start, end] = node.range!;
  const before = file.text.slice(0, start);
  const line = before.split('\n').length - 1;
  const character = start - (before.lastIndexOf('\n') + 1);
  const body = file.text.slice(start, end).split('\n')[0]!.replace(/\r$/, '');
  return { start: { line, character }, end: { line, character: character + body.length } };
}

function isTemplate(root: unknown): root is YAML.YAMLMap {
  if (!YAML.isMap(root)) return false;
  if (root.has('AWSTemplateFormatVersion')) return true;
  const res = root.get('Resources', true);
  return YAML.isMap(res) && res.items.some((p) => {
    const t = YAML.isMap(p.value) ? p.value.get('Type') : undefined;
    return typeof t === 'string' && t.startsWith('AWS::');
  });
}

export const cloudformationDetectors: Detector[] = [{
  id: 'cloudformation',
  globs: [...SAM_GLOBS, '**/template.json', '**/*.template.json', '**/cloudformation.y?(a)ml', '**/cloudformation.json'],
  examples: ['template.yaml', 'stack.template.yml', 'infra/template.json', 'stack.template.json', 'cloudformation.yaml', 'infra/cloudformation.json'],
  detect(file: SourceFile): Finding[] {
    let root: YAML.Node | null;
    try {
      root = parseCfn(file.text).contents;
    } catch (e) {
      if (e instanceof YAML.YAMLParseError) return [];
      throw e;
    }
    if (!isTemplate(root)) return [];
    const params = at(root, 'Parameters');
    // The SAM detector already reports Lambda runtimes in YAML templates it recognises; it does not read JSON.
    const samCovers = picomatch.isMatch(file.path, SAM_GLOBS, { dot: true }) && (root.has('AWSTemplateFormatVersion') || root.has('Transform'));
    const resources = root.get('Resources', true);
    if (!YAML.isMap(resources)) return [];
    const out: Finding[] = [];
    for (const p of resources.items) {
      const logical = YAML.isScalar(p.key) ? String(p.key.value) : '';
      const res = p.value;
      if (!YAML.isMap(res)) continue;
      const type = res.get('Type');
      if (typeof type !== 'string' || !hasResource('cloudformation', type)) continue;
      if (samCovers && type === 'AWS::Lambda::Function') continue;
      const props = res.get('Properties', true);
      const get = (path: string): Value | Value[] | undefined => {
        const node = at(props, path);
        if (!node) return undefined;
        const vals = valuesOf(file, params, node);
        if (vals.length === 0) return undefined;
        return vals.length === 1 ? vals[0] : vals;
      };
      for (const hit of matchResource('cloudformation', type, get)) {
        const f: Finding = {
          detector: 'cloudformation', ecosystem: 'runtime', name: hit.product, product: hit.product, version: hit.version,
          rawVersion: hit.raw.text, source: 'iac', file: file.path, range: hit.raw.range!, context: `${file.path} ${logical}`,
        };
        if (hit.extendedSupport) f.extendedSupport = hit.extendedSupport;
        if (hit.extendedSupportReason) f.extendedSupportReason = hit.extendedSupportReason;
        out.push(f);
      }
    }
    return out;
  },
}];
