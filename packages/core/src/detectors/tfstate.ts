import { hasResource, matchResource, type Value } from '../iac/resources.js';
import type { Range } from '../types.js';
import type { Detector, Finding, SourceFile } from './types.js';

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Pull the primitives at a dotted path; lists (state wraps nested blocks in arrays) are flattened. */
function collect(node: Json, segs: string[]): string[] {
  if (Array.isArray(node)) return node.flatMap((n) => collect(n, segs));
  if (segs.length === 0) return typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean' ? [String(node)] : [];
  return isObj(node) ? collect(node[segs[0]!], segs.slice(1)) : [];
}

interface Instance { address: string; type: string; values: Json; key: string; keyIsAddress: boolean }

const addr = (module: string | undefined, type: string, name: string, index: Json): string => {
  const suffix = typeof index === 'number' ? `[${index}]` : typeof index === 'string' ? `[${JSON.stringify(index)}]` : '';
  return `${module ? `${module}.` : ''}${type}.${name}${suffix}`;
};

/** State v4: `resources[].instances[].attributes`. */
function fromState(doc: Record<string, Json>): Instance[] {
  const out: Instance[] = [];
  if (!Array.isArray(doc['resources'])) return out;
  for (const r of doc['resources']) {
    if (!isObj(r) || r['mode'] === 'data' || typeof r['type'] !== 'string' || typeof r['name'] !== 'string') continue;
    const module = typeof r['module'] === 'string' ? r['module'] : undefined;
    for (const inst of Array.isArray(r['instances']) ? r['instances'] : []) {
      if (!isObj(inst)) continue;
      out.push({ address: addr(module, r['type'], r['name'], inst['index_key']), type: r['type'], values: inst['attributes'], key: r['type'], keyIsAddress: false });
    }
  }
  return out;
}

/** `terraform show -json`: `values.root_module` (state) or `planned_values.root_module` (plan). */
function fromShow(root: Json): Instance[] {
  const out: Instance[] = [];
  const visit = (m: Json, depth: number): void => {
    if (!isObj(m) || depth > 32) return;
    for (const r of Array.isArray(m['resources']) ? m['resources'] : []) {
      if (!isObj(r) || r['mode'] === 'data' || typeof r['type'] !== 'string' || typeof r['address'] !== 'string') continue;
      out.push({ address: r['address'], type: r['type'], values: r['values'], key: r['address'], keyIsAddress: true });
    }
    for (const c of Array.isArray(m['child_modules']) ? m['child_modules'] : []) visit(c, depth + 1);
  };
  visit(root, 0);
  return out;
}

function instances(doc: Json): Instance[] | undefined {
  if (!isObj(doc)) return undefined;
  if (Array.isArray(doc['resources'])) return fromState(doc);
  for (const k of ['values', 'planned_values']) {
    const v = doc[k];
    if (isObj(v) && 'root_module' in v) return fromShow(v['root_module']);
  }
  return undefined;
}

export const tfstateDetectors: Detector[] = [{
  id: 'tfstate',
  globs: ['**/*.tfstate', '**/*.tfstate.backup'],
  examples: ['terraform.tfstate', 'infra/prod/terraform.tfstate', 'terraform.tfstate.backup'],
  detect(file: SourceFile): Finding[] {
    let doc: Json;
    try { doc = JSON.parse(file.text); } catch (e) {
      if (file.path === '<stdin>' || /\.tfstate(\.backup)?$/.test(file.path)) throw new Error(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
    const found = instances(doc);
    if (!found) return [];
    const lines = file.text.split('\n');
    const synthetic = file.path === '<stdin>';
    let cursor = 0;
    const out: Finding[] = [];
    for (const inst of found) {
      const needle = inst.keyIsAddress ? `"address"` : `"type"`;
      const want = JSON.stringify(inst.key);
      let line = -1;
      for (let i = cursor; i < lines.length; i++) {
        const l = lines[i]!;
        const k = l.indexOf(needle);
        if (k >= 0 && l.slice(k + needle.length).replace(/^\s*:\s*/, '').startsWith(want)) { line = i; break; }
      }
      if (line >= 0) cursor = line; // a later instance of the same resource reuses its line
      const range: Range = synthetic || line < 0
        ? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
        : { start: { line, character: lines[line]!.search(/\S|$/) }, end: { line, character: lines[line]!.replace(/\r$/, '').length } };
      if (!hasResource('terraform', inst.type)) continue;
      const get = (path: string): Value | Value[] | undefined => {
        const vals = collect(inst.values, path.split('.'));
        if (vals.length === 0) return undefined;
        const mk = (text: string): Value => ({ text, range, file: file.path });
        return vals.length === 1 ? mk(vals[0]!) : vals.map(mk);
      };
      for (const hit of matchResource('terraform', inst.type, get)) {
        const f: Finding = {
          detector: 'tfstate', ecosystem: 'runtime', name: hit.product, product: hit.product, version: hit.version,
          rawVersion: hit.raw.text, source: 'iac', file: file.path, range, context: inst.address,
        };
        if (hit.extendedSupport) f.extendedSupport = hit.extendedSupport;
        if (hit.extendedSupportReason) f.extendedSupportReason = hit.extendedSupportReason;
        out.push(f);
      }
    }
    return out;
  },
}];
