import picomatch from 'picomatch';
import YAML from 'yaml';
import type { DetectContext } from '../types.js';
import { parseYamlDoc } from '../util/yaml.js';
import { text } from '../yaml-images.js';
import { includeInputs, interpolate, specDefaults, splitHeader } from './inputs.js';
import { deepMerge, type GlFile, type MapVal, type Val } from './merge.js';

/** An include that cannot be resolved without network access (`project:`, `remote:`, `template:`, `component:`, URLs). */
export interface Hint { file: GlFile; node: YAML.Scalar; kind: string; target: string; extra?: string }

export interface Loaded {
  /** Every loaded file in load order: the root first, then includes depth-first. */
  files: { file: GlFile; docs: YAML.Document.Parsed[] }[];
  /** The merged top level: includes first, each including file's own keys over them. */
  top: MapVal;
  hints: Hint[];
}

export type Warn = (file: string, message: string) => void;

const MAX_WALK = 10_000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

/** Root-relative path of a `local:` include; undefined when it escapes the repository. */
function normalize(p: string): string | undefined {
  const segs: string[] = [];
  for (const s of p.replace(/^\/+/, '').split('/')) {
    if (s === '' || s === '.') continue;
    if (s !== '..') segs.push(s);
    else if (!segs.length) return undefined;
    else segs.pop();
  }
  return segs.join('/');
}

/** Files matching a `local:` wildcard (`*` within a directory, `**` across directories), sorted. */
function expand(pattern: string, ctx: DetectContext): string[] | undefined {
  if (!ctx.listDir) return undefined;
  const segs = pattern.split('/');
  let fixed = 0;
  while (fixed < segs.length - 1 && !/[*?[{]/.test(segs[fixed]!)) fixed++;
  const isMatch = picomatch(pattern, { dot: true });
  const deep = pattern.includes('**');
  const maxDepth = segs.length - fixed - 1;
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number): void => {
    for (const n of [...ctx.listDir!(dir)].sort()) {
      if (++seen > MAX_WALK || SKIP_DIRS.has(n)) continue;
      const p = dir ? `${dir}/${n}` : n;
      if (isMatch(p) && ctx.readFile(p) !== undefined) out.push(p);
      else if (deep || depth < maxDepth) walk(p, depth + 1);
    }
  };
  walk(segs.slice(0, fixed).join('/'), 0);
  return out;
}

/** Stable text for an include's `inputs:`, so `inputs: {}` and no `inputs` compare equal. */
const canonicalInputs = (inputs: Map<string, string>): string =>
  JSON.stringify([...inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;

/** Loads a root pipeline file and everything it includes, resolving `spec: inputs` and merging top-level keys. */
export function loadPipeline(rootPath: string, rootText: string, ctx: DetectContext, warn: Warn): Loaded {
  const files: Loaded['files'] = [];
  const hints: Hint[] = [];
  /** Files on the current include chain; including one again is a cycle. */
  const stack = new Set<string>([rootPath]);
  /** Loaded `path + inputs` pairs: one template loads once per distinct inputs. */
  const seen = new Set<string>();

  const toVal = (n: unknown, file: GlFile, doc: YAML.Document.Parsed, depth: number): Val | undefined => {
    if (depth > 64) return undefined;
    if (YAML.isAlias(n)) return toVal(n.resolve(doc), file, doc, depth + 1);
    if (YAML.isSeq(n)) {
      if (n.tag === '!reference') {
        return { t: 'ref', path: n.items.map((i) => interpolate(text(i) ?? '', file.inputs)) };
      }
      return { t: 'seq', items: n.items.flatMap((i) => toVal(i, file, doc, depth + 1) ?? []) };
    }
    if (YAML.isMap(n)) {
      const m = new Map<string, Val>();
      const merges: Val[] = [];
      for (const p of n.items) {
        const rawKey = text(p.key);
        if (rawKey === undefined) continue;
        const k = interpolate(rawKey, file.inputs);
        const v = toVal(p.value, file, doc, depth + 1);
        if (v === undefined) continue;
        if (k === '<<') merges.push(...(v.t === 'seq' ? v.items : [v]));
        else m.set(k, v);
      }
      // YAML merge keys: explicit keys win over merged ones.
      for (const src of merges) if (src.t === 'map') for (const [k, v] of src.m) if (!m.has(k)) m.set(k, v);
      return { t: 'map', m };
    }
    if (YAML.isScalar(n)) {
      const s = text(n);
      return s === undefined ? undefined : { t: 'leaf', node: n, file, value: interpolate(s, file.inputs) };
    }
    return undefined;
  };

  const locals = (raw: string, file: GlFile): string[] => {
    const p = normalize(raw);
    if (p === undefined) { warn(file.path, `include ${raw} resolves outside the repository; not scanned`); return []; }
    if (!/[*?[{]/.test(p)) return [p];
    const found = expand(p, ctx);
    if (found === undefined) warn(file.path, `include ${raw} uses a wildcard that cannot be listed; not scanned`);
    return found ?? [];
  };

  const load = (path: string, src: string, passed: Map<string, string>, isRoot: boolean): MapVal | undefined => {
    let docs: YAML.Document.Parsed[];
    try {
      docs = parseYamlDoc(src);
    } catch (e) {
      if (isRoot) throw e;
      warn(path, `included file could not be parsed: ${firstLine(e)}`);
      return undefined;
    }
    const { header, body } = splitHeader(docs);
    const file: GlFile = { path, text: src, index: files.length, inputs: new Map([...specDefaults(header), ...passed]) };
    files.push({ file, docs: body });

    let own: MapVal = { t: 'map', m: new Map() };
    const includes: YAML.Node[] = [];
    for (const d of body) {
      if (!YAML.isMap(d.contents)) continue;
      const v = toVal(d.contents, file, d, 0);
      if (v) own = deepMerge(own, v) as MapVal;
      const inc = d.contents.get('include', true);
      if (YAML.isNode(inc)) includes.push(YAML.isAlias(inc) ? inc.resolve(d) ?? inc : inc);
    }
    own.m.delete('include');

    let acc: Val | undefined;
    const take = (p: string, inputs: Map<string, string>): void => {
      const key = `${p}\0${canonicalInputs(inputs)}`;
      if (stack.has(p) || seen.has(key)) return;
      seen.add(key);
      const t = ctx.readFile(p);
      if (t === undefined) { warn(path, `include ${p} not found`); return; }
      stack.add(p);
      const sub = load(p, t, inputs, false);
      stack.delete(p);
      if (sub) acc = deepMerge(acc, sub);
    };
    const hint = (node: unknown, kind: string, extra?: string): void => {
      const target = text(node);
      if (target === undefined || !YAML.isScalar(node)) return;
      hints.push({ file, node, kind, target: interpolate(target, file.inputs), ...(extra ? { extra } : {}) });
    };
    for (const inc of includes) {
      for (const item of YAML.isSeq(inc) ? inc.items : [inc]) {
        if (YAML.isScalar(item)) {
          const s = interpolate(text(item) ?? '', file.inputs);
          if (/^https?:\/\//i.test(s)) hint(item, 'remote');
          else if (s) for (const p of locals(s, file)) take(p, new Map());
          continue;
        }
        if (!YAML.isMap(item)) continue;
        const local = text(item.get('local', true));
        if (local !== undefined) {
          const inputs = includeInputs(item);
          for (const p of locals(interpolate(local, file.inputs), file)) take(p, inputs);
          continue;
        }
        const fileNode = item.get('file', true);
        const extra = YAML.isSeq(fileNode) ? fileNode.items.flatMap((i) => text(i) ?? []).join(', ') : text(fileNode);
        for (const kind of ['project', 'remote', 'template', 'component']) {
          if (item.has(kind)) { hint(item.get(kind, true), kind, kind === 'project' ? extra : undefined); break; }
        }
      }
    }
    return deepMerge(acc, own) as MapVal;
  };

  const top = load(rootPath, rootText, new Map(), true) ?? { t: 'map', m: new Map() };
  return { files, top, hints };
}
