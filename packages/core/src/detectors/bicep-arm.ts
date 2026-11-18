import YAML from 'yaml';
import { canonicalType, hasResource, inheritsExtended, matchResource, type Getter, type Parent, type Value } from '../iac/resources.js';
import type { Range } from '../types.js';
import type { DetectContext, Detector, Finding, SourceFile } from './types.js';
import { lookup, parseBicep, type BicepResource, type BNode } from './util/bicep.js';
import { scalarRange } from './util/yaml.js';

/** Where a parameter value was written by a parameter file; `null` when it is not a plain literal. */
interface Override { file: string; values: Map<string, Value | null> }

/** The reference that led to a value, so a finding can anchor on the property that uses it. */
const anchors = new WeakMap<Value, Range>();

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);
function normalise(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return out.join('/');
}

/** Replaces `//` and `/* *​/` comments (legal in ARM templates) with spaces, keeping offsets and strings intact. */
function stripJsonComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1); i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const stop = close === -1 ? text.length : close + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' '); i = stop;
    } else { out += c; i++; }
  }
  return out;
}

function parseJson(text: string): YAML.Document.Parsed | undefined {
  try {
    const doc = YAML.parseDocument(stripJsonComments(text), { keepSourceTokens: true });
    return doc.errors[0] ? undefined : doc;
  } catch { return undefined; }
}

function ymap(node: unknown, key: string): YAML.Node | undefined {
  if (!YAML.isMap(node)) return undefined;
  const lower = key.toLowerCase();
  for (const p of node.items) {
    if (YAML.isScalar(p.key) && String(p.key.value).toLowerCase() === lower && YAML.isNode(p.value)) return p.value;
  }
  return undefined;
}
const ypath = (node: unknown, path: string[]): YAML.Node[] => {
  if (path.length === 0) return YAML.isNode(node) ? [node] : [];
  if (YAML.isSeq(node)) return node.items.flatMap((i) => ypath(i, path));
  const next = ymap(node, path[0]!);
  return next ? ypath(next, path.slice(1)) : [];
};

function jsonLiteral(file: string, text: string, node: YAML.Node | undefined): Value | undefined {
  if (!YAML.isScalar(node) || !node.range) return undefined;
  const v = node.value;
  if (typeof v === 'string') return v.startsWith('[') ? undefined : { text: v, range: scalarRange(text, node), file };
  if (typeof v === 'number') return { text: text.slice(node.range[0], node.range[1]), range: scalarRange(text, node), file };
  return undefined;
}

// ---- parameter files --------------------------------------------------------------------------

function jsonParamFiles(path: string, ctx: DetectContext, names: string[], stem: string): Override[] {
  const out: Override[] = [];
  const dir = dirOf(path);
  const pat = new RegExp(`^(?:${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.)?parameters(?:\\.[^/]+)?\\.json$`, 'i');
  for (const n of names.filter((x) => pat.test(x)).sort()) {
    const full = join(dir, n);
    const text = ctx.readFile(full);
    const doc = text === undefined ? undefined : parseJson(text);
    const params = doc ? ymap(doc.contents, 'parameters') : undefined;
    if (!doc || !text || !YAML.isMap(params)) continue;
    const values = new Map<string, Value | null>();
    for (const p of params.items) {
      if (!YAML.isScalar(p.key)) continue;
      values.set(String(p.key.value), jsonLiteral(full, text, ymap(p.value, 'value')) ?? null);
    }
    out.push({ file: full, values });
  }
  return out;
}

function bicepParamFiles(path: string, ctx: DetectContext, names: string[]): Override[] {
  const dir = dirOf(path);
  const out: Override[] = [];
  for (const n of names.filter((x) => x.endsWith('.bicepparam')).sort()) {
    const full = join(dir, n);
    const text = ctx.readFile(full);
    if (text === undefined) continue;
    const m = parseBicep(text);
    if (m.using === undefined || normalise(join(dir, m.using)) !== normalise(path)) continue;
    const values = new Map<string, Value | null>();
    for (const [name, p] of m.params) {
      const v = p.value;
      values.set(name, v && ((v.kind === 'str' && !v.interpolated) || v.kind === 'num') ? { text: v.text, range: v.range, file: full } : null);
    }
    out.push({ file: full, values });
  }
  return out;
}

/** Merges a parameter's default with every parameter file that sets it (one value per environment file). */
function paramValues(name: string, def: Value | undefined, overrides: Override[], anchor: Range | undefined): Value[] {
  const out: Value[] = [];
  let unset = overrides.length === 0;
  for (const o of overrides) {
    if (!o.values.has(name)) { unset = true; continue; }
    const v = o.values.get(name);
    if (v) out.push({ ...v, via: `param ${name}` });
  }
  if (unset && def) out.push({ ...def, via: `param ${name}` });
  if (anchor) for (const v of out) anchors.set(v, anchor);
  return out;
}

// ---- emit -------------------------------------------------------------------------------------

function emit(file: SourceFile, symbol: string, type: string, get: (path: string) => Value | Value[] | undefined, out: Finding[], parent?: Parent): void {
  for (const hit of matchResource('arm', type, get, parent)) {
    const raw = hit.raw;
    if (!raw.range) continue;
    const f: Finding = {
      detector: 'bicep-arm', ecosystem: 'runtime', name: hit.product, product: hit.product, version: hit.version,
      rawVersion: raw.text, source: 'iac', file: raw.file ?? file.path, range: raw.range,
      context: `${file.path} ${symbol} ${hit.attrPath}${raw.via ? ` (${raw.via})` : ''}`,
    };
    const anchor = anchors.get(raw);
    if (anchor) f.anchor = { file: file.path, range: anchor };
    if (hit.extendedSupport) f.extendedSupport = hit.extendedSupport;
    if (hit.extendedSupportReason) f.extendedSupportReason = hit.extendedSupportReason;
    out.push(f);
  }
}

const CLUSTER = 'Microsoft.ContainerService/managedClusters';
const isCluster = (type: string): boolean => type.toLowerCase() === CLUSTER.toLowerCase();

const pack = (vals: Value[]): Value | Value[] | undefined => (vals.length === 0 ? undefined : vals.length === 1 ? vals[0] : vals);

// ---- Bicep ------------------------------------------------------------------------------------

function detectBicep(file: SourceFile, ctx: DetectContext): Finding[] {
  const model = parseBicep(file.text);
  if (model.resources.length === 0) return [];
  const names = ctx.listDir?.(dirOf(file.path)) ?? [];
  const stem = baseOf(file.path).replace(/\.bicep$/i, '');
  const overrides = [...bicepParamFiles(file.path, ctx, names), ...jsonParamFiles(file.path, ctx, names, stem)];

  const resolve = (node: BNode, anchor: Range | undefined, depth: number): Value[] => {
    switch (node.kind) {
      case 'str': return node.interpolated ? [] : [{ text: node.text, range: node.range, file: file.path }];
      case 'num': return [{ text: node.text, range: node.range, file: file.path }];
      case 'arr': return node.items.flatMap((i) => resolve(i, anchor, depth));
      case 'ref': {
        if (depth > 4) return [];
        const a = anchor ?? node.range;
        const p = model.params.get(node.name);
        if (p) {
          const def = p.value ? resolve(p.value, undefined, depth + 1)[0] : undefined;
          return paramValues(node.name, def, overrides, a);
        }
        const v = model.vars.get(node.name);
        if (v) {
          return resolve(v, a, depth + 1).map((x) => { const y = { ...x, via: `var ${node.name}` }; anchors.set(y, a); return y; });
        }
        return [];
      }
      default: return [];
    }
  };

  const getOf = (r: BicepResource): Getter => (path) =>
    pack(lookup(r.body, path.split('.')).flatMap((n) => resolve(n, undefined, 0)));
  const bySymbol = new Map<string, BicepResource>();
  const enclosing = new Map<BicepResource, BicepResource>();
  for (const r of model.resources) {
    bySymbol.set(r.symbol, r);
    for (const n of r.nested) enclosing.set(n, r);
  }
  /** The cluster a pool belongs to: its `parent:` symbol, else the resource it is declared inside. */
  const clusterOf = (r: BicepResource): Parent | undefined => {
    const ref = lookup(r.body, ['parent'])[0];
    const target = ref?.kind === 'ref' ? bySymbol.get(ref.name) : enclosing.get(r);
    if (!target || target.existing || target.body === undefined || !isCluster(target.type)) return undefined;
    return { type: CLUSTER, get: getOf(target), label: target.symbol };
  };

  const out: Finding[] = [];
  for (const r of model.resources) {
    if (r.existing || r.body === undefined) continue;
    const type = canonicalType('arm', r.type);
    if (!hasResource('arm', type)) continue;
    emit(file, r.symbol, type, getOf(r), out, inheritsExtended('arm', type) ? clusterOf(r) : undefined);
  }
  return out;
}

// ---- ARM JSON ---------------------------------------------------------------------------------

interface Scope { params: YAML.Node | undefined; variables: YAML.Node | undefined; overrides: Override[] }

function detectArm(file: SourceFile, ctx: DetectContext): Finding[] {
  const doc = parseJson(file.text);
  const root = doc?.contents;
  if (!doc || !YAML.isMap(root)) return [];
  const schema = ymap(root, '$schema');
  if (!YAML.isScalar(schema) || !/deploymenttemplate/i.test(String(schema.value))) return [];
  const names = ctx.listDir?.(dirOf(file.path)) ?? [];
  const stem = baseOf(file.path).replace(/\.json$/i, '');
  const outer: Scope = {
    params: ymap(root, 'parameters'), variables: ymap(root, 'variables'),
    overrides: jsonParamFiles(file.path, ctx, names, stem),
  };

  const resolve = (node: YAML.Node, scope: Scope, anchor: Range | undefined, depth: number): Value[] => {
    if (YAML.isSeq(node)) return node.items.flatMap((i) => (YAML.isNode(i) ? resolve(i, scope, anchor, depth) : []));
    if (!YAML.isScalar(node) || !node.range) return [];
    const v = node.value;
    const here = scalarRange(file.text, node);
    if (typeof v !== 'string') return jsonLiteral(file.path, file.text, node) ? [jsonLiteral(file.path, file.text, node)!] : [];
    if (!v.startsWith('[')) return [{ text: v, range: here, file: file.path }];
    if (depth > 4) return [];
    const a = anchor ?? here;
    const pm = /^\[\s*parameters\(\s*'([^']+)'\s*\)\s*\]$/i.exec(v);
    if (pm) {
      const def = ymap(ymap(scope.params, pm[1]!), 'defaultValue');
      const defValue = def ? resolve(def, scope, undefined, depth + 1)[0] : undefined;
      return paramValues(pm[1]!, defValue, scope.overrides, a);
    }
    const vm = /^\[\s*variables\(\s*'([^']+)'\s*\)\s*\]$/i.exec(v);
    if (vm) {
      const target = ymap(scope.variables, vm[1]!);
      return target ? resolve(target, scope, a, depth + 1).map((x) => { const y = { ...x, via: `variable ${vm[1]}` }; anchors.set(y, a); return y; }) : [];
    }
    return [];
  };

  const out: Finding[] = [];
  const literalName = (res: YAML.Node): string | undefined => {
    const n = ymap(res, 'name');
    return YAML.isScalar(n) && typeof n.value === 'string' && !n.value.startsWith('[') ? n.value : undefined;
  };
  const rawName = (res: YAML.Node): string => {
    const n = ymap(res, 'name');
    return YAML.isScalar(n) ? String(n.value) : '';
  };
  /** An `existing` cluster has no properties here, so a pool on it must make no extended-support claim. */
  const isExisting = (res: YAML.Node): boolean => {
    const e = ymap(res, 'existing');
    return YAML.isScalar(e) && e.value === true;
  };
  const clusterParent = (res: YAML.Node, scope: Scope): Parent => ({
    type: CLUSTER, label: rawName(res) || 'cluster',
    get: (path) => pack(ypath(res, path.split('.')).flatMap((n) => resolve(n, scope, undefined, 0))),
  });
  const visit = (res: YAML.Node, label: string, parentType: string | undefined, scope: Scope, enclosing: YAML.Node | undefined, siblings: Map<string, YAML.Node>): void => {
    if (!YAML.isMap(res)) return;
    const t = ymap(res, 'type');
    const rawType = YAML.isScalar(t) && typeof t.value === 'string' ? t.value : undefined;
    const full = rawType === undefined ? undefined
      : parentType && !rawType.toLowerCase().startsWith('microsoft.') ? `${parentType}/${rawType}` : rawType;
    const nameNode = ymap(res, 'name');
    const nameText = YAML.isScalar(nameNode) ? String(nameNode.value) : label;
    if (full !== undefined) {
      const type = canonicalType('arm', full);
      if (hasResource('arm', type)) {
        const get = (path: string): Value | Value[] | undefined =>
          pack(ypath(res, path.split('.')).flatMap((n) => resolve(n, scope, undefined, 0)));
        let parent: Parent | undefined;
        if (inheritsExtended('arm', type)) {
          if (enclosing && parentType && isCluster(parentType) && !isExisting(enclosing)) parent = clusterParent(enclosing, scope);
          else {
            const lit = literalName(res);
            const cluster = lit?.includes('/') ? siblings.get(lit.slice(0, lit.indexOf('/')).toLowerCase()) : undefined;
            if (cluster) parent = clusterParent(cluster, scope);
          }
        }
        emit(file, nameText || type, type, get, out, parent);
      }
      if (type.toLowerCase() === 'microsoft.resources/deployments') {
        const inner = ypath(res, ['properties', 'template'])[0];
        const innerScope = ymap(ymap(ymap(res, 'properties'), 'expressionEvaluationOptions'), 'scope');
        const isInner = YAML.isScalar(innerScope) && String(innerScope.value).toLowerCase() === 'inner';
        const next: Scope = isInner && inner
          ? { params: ymap(inner, 'parameters'), variables: ymap(inner, 'variables'), overrides: [] }
          : scope;
        if (inner) forEach(ymap(inner, 'resources'), full, next, res);
      }
    }
    forEach(ymap(res, 'resources'), full, scope, res);
  };
  const forEach = (list: YAML.Node | undefined, parentType: string | undefined, scope: Scope, enclosing?: YAML.Node): void => {
    const items = YAML.isSeq(list) ? list.items.map((r) => ({ r, key: '' }))
      : YAML.isMap(list) ? list.items.map((p) => ({ r: p.value, key: YAML.isScalar(p.key) ? String(p.key.value) : '' })) // languageVersion 2.0: symbolic names
      : [];
    const siblings = new Map<string, YAML.Node>();
    for (const { r } of items) {
      if (!YAML.isNode(r)) continue;
      const type = ymap(r, 'type');
      const lit = literalName(r);
      if (lit && YAML.isScalar(type) && isCluster(String(type.value)) && !isExisting(r)) siblings.set(lit.toLowerCase(), r);
    }
    for (const { r, key } of items) if (YAML.isNode(r)) visit(r, key, parentType, scope, enclosing, siblings);
  };
  forEach(ymap(root, 'resources'), undefined, outer);
  return out;
}

export const bicepArmDetectors: Detector[] = [{
  id: 'bicep-arm',
  globs: ['**/*.bicep', '**/azuredeploy.json', '**/*.arm.json', '**/mainTemplate.json', '**/template.json', '**/*.template.json'],
  examples: ['main.bicep', 'infra/aks.bicep', 'azuredeploy.json', 'infra/cluster.arm.json', 'mainTemplate.json', 'template.json', 'infra/app.template.json'],
  detect(file: SourceFile, ctx: DetectContext): Finding[] {
    return /\.bicep$/i.test(file.path) ? detectBicep(file, ctx) : detectArm(file, ctx);
  },
}];
