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

/**
 * Offset of the first JSON syntax error in `t` (t.length for a truncated document). Only used after JSON.parse
 * has failed: the engine's own message quotes text around the error, which in a state file can be a secret.
 */
export function jsonErrorOffset(t: string): number {
  let i = 0;
  const ws = (): void => { while (i < t.length && ' \t\n\r'.includes(t[i]!)) i++; };
  const fail = (): never => { throw i; };
  const lit = (w: string): void => { for (const c of w) { if (t[i] !== c) fail(); i++; } };
  const str = (): void => {
    i++;
    while (i < t.length && t[i] !== '"') {
      const c = t.charCodeAt(i);
      if (c < 0x20) fail();
      if (t[i] === '\\') {
        i++;
        if (t[i] === 'u') { for (let k = 1; k <= 4; k++) if (!/[0-9a-fA-F]/.test(t[i + k] ?? '')) { i += k; fail(); } i += 5; }
        else if (t[i] !== undefined && '"\\/bfnrt'.includes(t[i]!)) i++;
        else fail();
      } else i++;
    }
    if (i >= t.length) fail();
    i++;
  };
  const num = (): void => {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(t.slice(i, i + 64));
    if (!m || m[0] === '' || m[0] === '-') fail();
    i += m![0].length;
  };
  const value = (depth: number): void => {
    ws();
    const c = t[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++; ws();
      if (t[i] === close) { i++; return; }
      for (;;) {
        if (c === '{') { ws(); if (t[i] !== '"') fail(); str(); ws(); if (t[i] !== ':') fail(); i++; }
        value(depth + 1); ws();
        if (t[i] === ',') { i++; continue; }
        if (t[i] === close) { i++; return; }
        fail();
      }
    }
    if (c === '"') return str();
    if (c === 't') return lit('true');
    if (c === 'f') return lit('false');
    if (c === 'n') return lit('null');
    return num();
  };
  try { value(0); ws(); if (i < t.length) fail(); } catch (e) { if (typeof e === 'number') return Math.min(e, t.length); throw e; }
  return t.length;
}

/** "Not valid JSON at line N" — a position only, never the engine message (which quotes the document). */
export function invalidJsonMessage(text: string): string {
  const off = jsonErrorOffset(text);
  if (off >= text.length) return 'Not valid JSON (unexpected end of input)';
  let line = 1;
  for (let k = 0; k < off; k++) if (text.charCodeAt(k) === 10) line++;
  return `Not valid JSON at line ${line}`;
}

/** True when `text` is a Terraform state or `terraform show -json` document (whether or not it has supported resources). */
export function isTerraformJson(text: string): boolean {
  try { return instances(JSON.parse(text)) !== undefined; } catch { return false; }
}

/**
 * `group` is the resource's ordinal in the document: its instances share one anchor line. `emit: false` marks a
 * placeholder (a data source, or a resource with no instances) that is never reported but still occupies a
 * `"type"` line, so the forward line search has to step past it.
 */
interface Instance { address: string; type: string; values: Json; key: string; keyIsAddress: boolean; group: number; emit: boolean }

const addr = (module: string | undefined, type: string, name: string, index: Json): string => {
  const suffix = typeof index === 'number' ? `[${index}]` : typeof index === 'string' ? `[${JSON.stringify(index)}]` : '';
  return `${module ? `${module}.` : ''}${type}.${name}${suffix}`;
};

/** State v4: `resources[].instances[].attributes`. */
function fromState(doc: Record<string, Json>): Instance[] {
  const out: Instance[] = [];
  if (!Array.isArray(doc['resources'])) return out;
  let group = 0;
  for (const r of doc['resources']) {
    if (!isObj(r) || typeof r['type'] !== 'string' || typeof r['name'] !== 'string') continue;
    group++;
    const base = { type: r['type'], key: r['type'], keyIsAddress: false, group };
    // Terraform writes data sources before managed resources of the same type, so they must still advance the line search.
    const insts = r['mode'] === 'data' ? [] : (Array.isArray(r['instances']) ? r['instances'] : []).filter(isObj);
    if (insts.length === 0) { out.push({ ...base, address: '', values: undefined, emit: false }); continue; }
    const module = typeof r['module'] === 'string' ? r['module'] : undefined;
    for (const inst of insts) out.push({ ...base, address: addr(module, r['type'], r['name'], inst['index_key']), values: inst['attributes'], emit: true });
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
      out.push({ address: r['address'], type: r['type'], values: r['values'], key: r['address'], keyIsAddress: true, group: out.length + 1, emit: true });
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
    try { doc = JSON.parse(file.text); } catch {
      // Never include the engine's message: it quotes the text around the error, which may be a secret.
      if (file.path === '<stdin>' || /\.tfstate(\.backup)?$/.test(file.path)) throw new Error(invalidJsonMessage(file.text));
      return [];
    }
    const found = instances(doc);
    if (!found) return [];
    const lines = file.text.split('\n');
    const synthetic = file.path === '<stdin>';
    let cursor = 0;
    let group = -1;
    let line = -1;
    const out: Finding[] = [];
    for (const inst of found) {
      if (inst.group !== group) {
        // One forward search per resource; later instances of the same resource reuse its line.
        group = inst.group;
        line = -1;
        const needle = inst.keyIsAddress ? `"address"` : `"type"`;
        const want = JSON.stringify(inst.key);
        for (let i = cursor; i < lines.length; i++) {
          const l = lines[i]!;
          const k = l.indexOf(needle);
          if (k >= 0 && l.slice(k + needle.length).replace(/^\s*:\s*/, '').startsWith(want)) { line = i; break; }
        }
        if (line >= 0) cursor = line + 1; // step past it so the next resource of the same type finds its own line
      }
      if (!inst.emit) continue;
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
