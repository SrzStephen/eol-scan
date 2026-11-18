import { hasResource, inheritsExtended, matchResource, terraformModule, type IacHit, type Parent, type Value } from '../iac/resources.js';
import { bodyGetter, dirOf, loadDir, normalisePath, type DirModel, type Scope } from '../iac/tf-resolve.js';
import { lowerBound } from '../ranges.js';
import type { Range } from '../types.js';
import type { DetectContext, Detector, Finding } from './types.js';
import type { HclBlock, HclBody, HclExpr } from './util/hcl.js';

/** Module arguments that are not inputs. */
const META = new Set(['source', 'version', 'count', 'for_each', 'providers', 'depends_on']);
const MAX_MODULE_DEPTH = 3;

const same = (a: Range, b: Range): boolean =>
  a.start.line === b.start.line && a.start.character === b.start.character && a.end.line === b.end.line && a.end.character === b.end.character;

/** Location of the attribute expression an attribute path ends at, for anchoring. */
function exprAt(body: HclBody, path: string): HclExpr | undefined {
  const segs = path.split('.');
  let b: HclBody | undefined = body;
  for (const s of segs) {
    const a = b.attrs.get(s);
    if (a) return a;
    b = b.blocks.find((x) => x.type === s)?.body;
    if (!b) return undefined;
  }
  return undefined;
}

function finding(hit: IacHit, anchorFile: string, anchorExpr: HclExpr | undefined, context: string): Finding | undefined {
  const raw: Value = hit.raw;
  if (!raw.range || !raw.file) return undefined;
  const f: Finding = {
    detector: 'terraform', ecosystem: 'runtime', name: hit.product, product: hit.product, version: hit.version,
    rawVersion: raw.text, source: 'iac', file: raw.file, range: raw.range, context,
  };
  if (anchorExpr && (raw.file !== anchorFile || !same(raw.range, anchorExpr.range))) f.anchor = { file: anchorFile, range: anchorExpr.range };
  if (hit.extendedSupport) f.extendedSupport = hit.extendedSupport;
  if (hit.extendedSupportReason) f.extendedSupportReason = hit.extendedSupportReason;
  return f;
}

const via = (v: Value): string => (v.via ? ` (${v.via})` : '');

const CLUSTER_REF = /^azurerm_kubernetes_cluster\.([A-Za-z_][\w-]*)(?:\[[^\]]*\])?\.id$/;

/** The cluster a standalone node pool points at, when it is a resource in the same module directory. */
function clusterParent(block: HclBlock, scope: Scope): Parent | undefined {
  const ref = block.body.attrs.get('kubernetes_cluster_id')?.text.trim();
  const name = ref && CLUSTER_REF.exec(ref)?.[1];
  if (!name) return undefined;
  for (const f of scope.model.files) {
    for (const b of f.body.blocks) {
      if (b.type === 'resource' && b.labels[0] === 'azurerm_kubernetes_cluster' && b.labels[1] === name) {
        return { type: 'azurerm_kubernetes_cluster', get: bodyGetter(b.body, f.path, scope), label: `azurerm_kubernetes_cluster.${name}` };
      }
    }
  }
  return undefined;
}

function resourceFindings(block: HclBlock, file: string, scope: Scope, ctxPrefix: string, onlyFromOutside?: string): Finding[] {
  const [type, name] = block.labels;
  if (!type || !hasResource('terraform', type)) return [];
  const out: Finding[] = [];
  for (const hit of matchResource('terraform', type, bodyGetter(block.body, file, scope), inheritsExtended('terraform', type) ? clusterParent(block, scope) : undefined)) {
    if (onlyFromOutside !== undefined && hit.raw.file !== undefined && dirOf(hit.raw.file) === onlyFromOutside) continue;
    const f = finding(hit, file, exprAt(block.body, hit.attrPath), `${ctxPrefix}${type}.${name} ${hit.attrPath} ${hit.raw.text}${via(hit.raw)}`);
    if (f) out.push(f);
  }
  return out;
}

function moduleFindings(block: HclBlock, file: string, scope: Scope, ctx: DetectContext, depth: number, seen: Set<string>): Finding[] {
  const src = block.body.attrs.get('source');
  if (src?.kind !== 'string' || typeof src.value !== 'string') return [];
  const source = src.value;
  const name = block.labels[0] ?? '?';
  const known = terraformModule(source);
  if (known) {
    const used = new Map<string, string>();
    const own = bodyGetter(block.body, file, scope);
    const get = (path: string): Value | Value[] | undefined => {
      const [head, ...rest] = path.split('.');
      for (const input of known.inputs[head!] ?? []) {
        if (!block.body.attrs.has(input)) continue;
        used.set(head!, input);
        return own([input, ...rest].join('.'));
      }
      return undefined;
    };
    const out: Finding[] = [];
    for (const hit of matchResource('terraform', known.type, get)) {
      const head = hit.attrPath.split('.')[0]!;
      const input = used.get(head) ?? head;
      const f = finding(hit, file, block.body.attrs.get(input), `${file} module.${name} (${known.source}) ${input} ${hit.raw.text}${via(hit.raw)}`);
      if (f) out.push(f);
    }
    return out;
  }
  if (!source.startsWith('./') && !source.startsWith('../')) return [];
  if (depth >= MAX_MODULE_DEPTH) return [];
  const childDir = normalisePath(`${dirOf(file)}/${source}`);
  if (childDir === undefined || seen.has(childDir)) return [];
  const child = loadDir(childDir, ctx);
  const inputs = new Map<string, { loc: { expr: HclExpr; file: string }; scope: Scope }>();
  for (const [k, e] of block.body.attrs) if (!META.has(k)) inputs.set(k, { loc: { expr: e, file }, scope });
  const childScope: Scope = { model: child, inputs };
  const out: Finding[] = [];
  const nextSeen = new Set([...seen, childDir]);
  for (const f of child.files) {
    for (const b of f.body.blocks) {
      if (b.type === 'resource') out.push(...resourceFindings(b, f.path, childScope, `${file} module.${name} → `, childDir));
      else if (b.type === 'module') {
        out.push(...moduleFindings(b, f.path, childScope, ctx, depth + 1, nextSeen).filter((x) => dirOf(x.file) !== childDir));
      }
    }
  }
  return out;
}

function fileFindings(path: string, model: DirModel, ctx: DetectContext): Finding[] {
  const tf = model.files.find((f) => f.path === path);
  if (!tf) return [];
  const scope: Scope = { model };
  const out: Finding[] = [];
  for (const b of tf.body.blocks) {
    if (b.type === 'terraform') {
      const rv = b.body.attrs.get('required_version');
      if (rv?.kind === 'string' && typeof rv.value === 'string') {
        const product = model.opentofu ? 'opentofu' : 'terraform';
        const f: Finding = {
          detector: 'terraform', ecosystem: 'runtime', name: product, product, rawVersion: rv.value, source: 'range',
          file: path, range: rv.range, context: `${path} required_version ${rv.value}`,
        };
        const v = lowerBound(rv.value, 'ruby');
        if (v !== undefined) f.version = v;
        out.push(f);
      }
    } else if (b.type === 'resource') {
      out.push(...resourceFindings(b, path, scope, `${path} `));
    } else if (b.type === 'module') {
      out.push(...moduleFindings(b, path, scope, ctx, 0, new Set([model.dir])));
    }
  }
  const line = (f: Finding): number => (f.anchor?.file === path ? f.anchor.range.start.line : f.file === path ? f.range.start.line : 0);
  return out.sort((a, b) => line(a) - line(b));
}

export const terraformDetectors: Detector[] = [{
  id: 'terraform',
  globs: ['**/*.tf', '**/*.tf.json', '**/*.tofu'],
  examples: ['main.tf', 'infra/network.tf', 'main.tf.json', 'main.tofu'],
  detect(file, ctx) {
    const model = loadDir(dirOf(file.path), ctx, file);
    return fileFindings(file.path, model, ctx);
  },
}];
