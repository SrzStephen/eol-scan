/**
 * Static resolution of Terraform values within one module directory: variable defaults, tfvars,
 * locals, object attributes, simple templates and inputs passed to local modules. Nothing is
 * evaluated: function calls, conditionals and for-expressions stay unresolved.
 */
import type { DetectContext } from '../detectors/types.js';
import { parseHcl, parseHclJson, parseJsonAttrs, type HclBody, type HclExpr } from '../detectors/util/hcl.js';
import type { Value } from './resources.js';

export interface TfFile { path: string; body: HclBody }
export interface Located { expr: HclExpr; file: string }
export interface Scope { model: DirModel; inputs?: Map<string, { loc: Located; scope: Scope }> }
export interface DirModel {
  dir: string; files: TfFile[];
  vars: Map<string, Located>; locals: Map<string, Located>;
  opentofu: boolean;
}

export type Resolved =
  | { k: 'scalar'; v: Value }
  | { k: 'list'; vs: Value[] }
  | { k: 'object'; entries: Map<string, HclExpr>; file: string; scope: Scope; via?: string };

const MAX_DEPTH = 10;
const TF = /\.(?:tf|tf\.json|tofu)$/;

export const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const joinPath = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** Normalises `a/b/../c` style paths; returns undefined when the path leaves the root. */
export function normalisePath(p: string): string | undefined {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length === 0) return undefined; out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}

function parse(path: string, text: string): HclBody | undefined {
  try { return path.endsWith('.json') ? parseHclJson(text) : parseHcl(text); } catch { return undefined; }
}

const memo = new WeakMap<DetectContext, Map<string, DirModel>>();

export function loadDir(dir: string, ctx: DetectContext, current?: { path: string; text: string }): DirModel {
  let byDir = memo.get(ctx);
  if (!byDir) { byDir = new Map(); memo.set(ctx, byDir); }
  const hit = byDir.get(dir);
  if (hit) return hit;

  const read = (name: string): string | undefined => {
    const p = joinPath(dir, name);
    return current && p === current.path ? current.text : ctx.readFile(p);
  };
  const names = ctx.listDir
    ? ctx.listDir(dir)
    : [...new Set([...(current ? [current.path.slice(current.path.lastIndexOf('/') + 1)] : []), 'main.tf', 'variables.tf', 'locals.tf', 'terraform.tfvars', 'terraform.tfvars.json'])];
  const files: TfFile[] = [];
  for (const n of names.filter((x) => TF.test(x)).sort()) {
    const text = read(n);
    const body = text === undefined ? undefined : parse(n, text);
    if (body) files.push({ path: joinPath(dir, n), body });
  }
  const vars = new Map<string, Located>();
  const locals = new Map<string, Located>();
  for (const f of files) {
    for (const b of f.body.blocks) {
      if (b.type === 'variable' && b.labels[0]) {
        const d = b.body.attrs.get('default');
        if (d) vars.set(b.labels[0], { expr: d, file: f.path });
      } else if (b.type === 'locals') {
        for (const [k, e] of b.body.attrs) locals.set(k, { expr: e, file: f.path });
      }
    }
  }
  const tfvars = ['terraform.tfvars', 'terraform.tfvars.json', ...names.filter((n) => /\.auto\.tfvars(?:\.json)?$/.test(n)).sort()];
  for (const n of tfvars) {
    if (!names.includes(n) && ctx.listDir) continue;
    const text = read(n);
    if (text === undefined) continue;
    let attrs: Map<string, HclExpr>;
    try { attrs = n.endsWith('.json') ? parseJsonAttrs(text) : parseHcl(text).attrs; } catch { continue; }
    for (const [k, e] of attrs) vars.set(k, { expr: e, file: joinPath(dir, n) });
  }
  const opentofu = names.some((n) => n.endsWith('.tofu') || n === '.opentofu-version') || ctx.readFile('.opentofu-version') !== undefined;
  const model: DirModel = { dir, files, vars, locals, opentofu };
  byDir.set(dir, model);
  return model;
}

function scalarOf(r: Resolved | undefined): Value | undefined {
  return r?.k === 'scalar' ? r.v : undefined;
}

function navigate(r: Resolved | undefined, segs: string[], depth: number): Resolved | undefined {
  let cur = r;
  for (const s of segs) {
    if (cur?.k !== 'object') return undefined;
    const e = cur.entries.get(s);
    if (!e) return undefined;
    const via = cur.via;
    cur = resolveExpr({ expr: e, file: cur.file }, cur.scope, depth + 1);
    if (cur?.k === 'scalar' && via && !cur.v.via) cur = { k: 'scalar', v: { ...cur.v, via } };
  }
  return cur;
}

function lookupRef(ref: string, scope: Scope, depth: number): Resolved | undefined {
  const [root, name, ...rest] = ref.split('.');
  if (!name) return undefined;
  let base: Resolved | undefined;
  if (root === 'var') {
    const input = scope.inputs?.get(name);
    if (input) base = resolveExpr(input.loc, input.scope, depth + 1);
    else {
      const v = scope.model.vars.get(name);
      base = v ? resolveExpr(v, scope, depth + 1) : undefined;
    }
  } else if (root === 'local') {
    const l = scope.model.locals.get(name);
    base = l ? resolveExpr(l, scope, depth + 1) : undefined;
  }
  const viaFirst = (r: Resolved | undefined): Resolved | undefined => {
    if (r?.k === 'scalar') return { k: 'scalar', v: { ...r.v, via: ref } };
    if (r?.k === 'object') return { ...r, via: ref };
    return r;
  };
  return viaFirst(navigate(base?.k === 'object' ? { ...base, via: ref } : base, rest, depth));
}

export function resolveExpr(loc: Located, scope: Scope, depth = 0): Resolved | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const e = loc.expr;
  switch (e.kind) {
    case 'string':
    case 'number':
      return { k: 'scalar', v: { text: String(e.value), range: e.range, file: loc.file } };
    case 'bool':
      return { k: 'scalar', v: { text: String(e.value), range: e.range, file: loc.file } };
    case 'ref':
      return lookupRef(e.ref!, scope, depth);
    case 'template': {
      const parts = e.parts ?? [];
      if (parts.length === 1 && 'ref' in parts[0]!) return lookupRef(parts[0].ref, scope, depth);
      let text = '';
      for (const p of parts) {
        if ('lit' in p) text += p.lit;
        else if ('ref' in p) {
          const v = scalarOf(lookupRef(p.ref, scope, depth));
          if (!v) return undefined;
          text += v.text;
        } else return undefined;
      }
      return { k: 'scalar', v: { text, range: e.range, file: loc.file, via: e.text } };
    }
    case 'tuple': {
      const vs: Value[] = [];
      for (const it of e.items ?? []) {
        const v = scalarOf(resolveExpr({ expr: it, file: loc.file }, scope, depth + 1));
        if (v) vs.push(v);
      }
      return { k: 'list', vs };
    }
    case 'object':
      return { k: 'object', entries: e.entries!, file: loc.file, scope };
    default:
      return undefined;
  }
}

/** A getter over a block body: `a.b.c` walks nested blocks, then object attributes. */
export function bodyGetter(body: HclBody, file: string, scope: Scope): (path: string) => Value | Value[] | undefined {
  return (path) => {
    const segs = path.split('.');
    let b: HclBody | undefined = body;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]!;
      const attr = b.attrs.get(s);
      if (attr) {
        const r = navigate(resolveExpr({ expr: attr, file }, scope), segs.slice(i + 1), 0);
        if (r?.k === 'scalar') return r.v;
        if (r?.k === 'list') return r.vs;
        return undefined;
      }
      b = b.blocks.find((x) => x.type === s)?.body;
      if (!b) return undefined;
    }
    return undefined;
  };
}
