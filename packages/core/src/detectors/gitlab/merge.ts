import type YAML from 'yaml';

/** A loaded pipeline file. `inputs` are the `spec: inputs` values in effect for it. */
export interface GlFile { path: string; text: string; index: number; inputs: Map<string, string> }

/** A YAML value detached from its document, remembering where each scalar was written. */
export interface Leaf { t: 'leaf'; node: YAML.Scalar; file: GlFile; value: string }
export interface RefVal { t: 'ref'; path: string[] }
export interface SeqVal { t: 'seq'; items: Val[] }
export interface MapVal { t: 'map'; m: Map<string, Val> }
export type Val = Leaf | RefVal | SeqVal | MapVal;

/** GitLab allows 11 levels of `extends` and 10 of nested `!reference`. */
export const MAX_EXTENDS = 11;
export const MAX_REFERENCE = 10;

/** Deep merge: maps merge key by key, anything else (arrays included) is replaced by the later value. */
export function deepMerge(a: Val | undefined, b: Val): Val {
  if (a?.t !== 'map' || b.t !== 'map') return b;
  const m = new Map(a.m);
  for (const [k, v] of b.m) m.set(k, deepMerge(m.get(k), v));
  return { t: 'map', m };
}

export interface ResolvedJob { val: MapVal; ancestors: Set<string>; refs: Set<string> }

const names = (v: Val | undefined): string[] =>
  v?.t === 'leaf' ? [v.value] : v?.t === 'seq' ? v.items.flatMap((i) => (i.t === 'leaf' ? [i.value] : [])) : [];

/** A merged pipeline: `extends:` and `!reference` resolution over its top-level keys. */
export class Pipeline {
  private readonly memo = new Map<string, ResolvedJob | undefined>();
  constructor(readonly top: MapVal) {}

  private extended(name: string, depth: number, stack: Set<string>): { val: MapVal; ancestors: Set<string> } | undefined {
    const own = this.top.m.get(name);
    if (own?.t !== 'map') return undefined;
    const ancestors = new Set<string>();
    let acc: Val | undefined;
    const next = new Set(stack).add(name);
    if (depth < MAX_EXTENDS) {
      for (const parent of names(own.m.get('extends'))) {
        if (next.has(parent)) continue; // cycle
        const r = this.extended(parent, depth + 1, next);
        if (!r) continue;
        ancestors.add(parent);
        for (const a of r.ancestors) ancestors.add(a);
        acc = deepMerge(acc, r.val);
      }
    }
    const m = new Map(own.m);
    m.delete('extends');
    return { val: deepMerge(acc, { t: 'map', m }) as MapVal, ancestors };
  }

  /** A top-level job with `extends:` merged in and `!reference` tags resolved. */
  resolve(name: string): ResolvedJob | undefined {
    if (this.memo.has(name)) return this.memo.get(name);
    const e = this.extended(name, 0, new Set());
    let out: ResolvedJob | undefined;
    if (e) {
      const refs = new Set<string>();
      out = { val: this.deref(e.val, refs, 0) as MapVal, ancestors: e.ancestors, refs };
    }
    this.memo.set(name, out);
    return out;
  }

  /** Resolves `!reference [job, key, ...]` tags inside a value. Sequence items that reference a sequence are flattened. */
  deref(v: Val | undefined, refs: Set<string>, depth: number): Val | undefined {
    if (v === undefined) return undefined;
    switch (v.t) {
      case 'leaf': return v;
      case 'ref': {
        if (depth >= MAX_REFERENCE || !v.path.length) return undefined;
        const [head, ...rest] = v.path as [string, ...string[]];
        refs.add(head);
        const top = this.top.m.get(head);
        let cur: Val | undefined = top?.t === 'map' ? this.extended(head, 0, new Set())?.val : top;
        for (const k of rest) cur = cur?.t === 'map' ? cur.m.get(k) : undefined;
        return this.deref(cur, refs, depth + 1);
      }
      case 'seq': {
        const items: Val[] = [];
        for (const i of v.items) {
          const r = this.deref(i, refs, depth);
          if (r === undefined) continue;
          if (i.t === 'ref' && r.t === 'seq') items.push(...r.items);
          else items.push(r);
        }
        return { t: 'seq', items };
      }
      case 'map': {
        const m = new Map<string, Val>();
        for (const [k, x] of v.m) {
          const r = this.deref(x, refs, depth);
          if (r !== undefined) m.set(k, r);
        }
        return { t: 'map', m };
      }
    }
  }
}
