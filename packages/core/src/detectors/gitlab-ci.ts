import YAML from 'yaml';
import type { Detector, DetectContext, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { interpolate } from './gitlab/inputs.js';
import { loadPipeline, type Loaded } from './gitlab/load.js';
import { Pipeline, type GlFile, type Leaf, type ResolvedJob, type Val } from './gitlab/merge.js';
import { scalarRange } from './util/yaml.js';
import { substitute, text } from './yaml-images.js';

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const ROOTS = ['.gitlab-ci.yml', '.gitlab-ci.yaml'];
/** Top-level keys that are not jobs. */
const RESERVED = new Set(['image', 'services', 'stages', 'types', 'variables', 'include', 'workflow', 'default', 'before_script', 'after_script', 'cache', 'spec']);
const MAX_EXPAND = 10;
const MAX_LEN = 4096;

type Owner = { kind: 'job'; name: string } | { kind: 'default' };
/** An image or service reference as written in a file. */
interface Written { file: GlFile; node: YAML.Scalar; value: string; prefix: string; owner: Owner }
interface Use { job: string; via: string; ref: string }

/** Expands `$VAR` references until nothing changes (at most 10 rounds). */
function expand(s: string, env: Map<string, string>): string {
  for (let i = 0; i < MAX_EXPAND && s.includes('$') && s.length < MAX_LEN; i++) {
    const n = substitute(s, env);
    if (n === s) break;
    s = n;
  }
  return s;
}

function vars(v: Val | undefined, into: Map<string, string>): Map<string, string> {
  const m = new Map(into);
  if (v?.t !== 'map') return m;
  for (const [k, x] of v.m) {
    // `VAR: { value: "x" }` is the long form.
    const leaf = x.t === 'map' ? x.m.get('value') : x;
    if (leaf?.t === 'leaf') m.set(k, leaf.value);
  }
  return m;
}

/** Expands variables that refer to other variables, repeatedly (at most 10 rounds). */
function expandAll(env: Map<string, string>): Map<string, string> {
  const out = new Map(env);
  for (let i = 0; i < MAX_EXPAND; i++) {
    let changed = false;
    for (const [k, v] of out) {
      if (!v.includes('$') || v.length >= MAX_LEN) continue;
      const n = substitute(v, out);
      if (n !== v) { out.set(k, n); changed = true; }
    }
    if (!changed) break;
  }
  return out;
}

/** The scalar naming an image: a string, or a mapping's `name`. */
function leafOf(v: Val | undefined): Leaf | undefined {
  const x = v?.t === 'map' ? v.m.get('name') : v;
  return x?.t === 'leaf' ? x : undefined;
}

/** Every image and service scalar written in the loaded files, in file then source order. */
function writtenRefs(loaded: Loaded): Map<YAML.Node, Written> {
  const out = new Map<YAML.Node, Written>();
  for (const { file, docs } of loaded.files) {
    const b = base(file.path);
    const add = (node: unknown, prefix: string, owner: Owner): void => {
      const scalar = YAML.isMap(node) ? node.get('name', true) : node;
      const raw = text(scalar);
      if (raw === undefined || !YAML.isScalar(scalar) || out.has(scalar)) return;
      out.set(scalar, { file, node: scalar, value: interpolate(raw, file.inputs), prefix, owner });
    };
    const section = (owner: YAML.YAMLMap, label: string, who: Owner): void => {
      add(owner.get('image', true), `${label} image`, who);
      const services = owner.get('services', true);
      if (YAML.isSeq(services)) for (const s of services.items) add(s, `${label} service`, who);
    };
    for (const doc of docs) {
      if (!YAML.isMap(doc.contents)) continue;
      for (const p of doc.contents.items) {
        const key = text(p.key);
        if (key === undefined) continue;
        if (key === 'image') add(p.value, `${b} image`, { kind: 'default' });
        else if (key === 'default' && YAML.isMap(p.value)) section(p.value, `${b} default`, { kind: 'default' });
        else if (!RESERVED.has(key) && YAML.isMap(p.value)) section(p.value, `${b} job "${key}"`, { kind: 'job', name: key });
      }
    }
  }
  return out;
}

function via(owner: Owner, job: string, r: ResolvedJob): string {
  if (owner.kind === 'default') return 'default';
  if (owner.name === job) return '';
  if (r.ancestors.has(owner.name)) return `extends ${owner.name}`;
  if (r.refs.has(owner.name)) return `!reference ${owner.name}`;
  return owner.name;
}

/** ` (used by a, b via extends .base)`; empty when the only user is the job the reference is written in. */
function usedBy(uses: Use[]): string {
  if (uses.every((u) => u.via === '')) return '';
  const groups = new Map<string, string[]>();
  for (const u of uses) {
    const g = groups.get(u.via) ?? [];
    if (!g.includes(u.job)) g.push(u.job);
    groups.set(u.via, g);
  }
  return ` (used by ${[...groups].map(([v, jobs]) => `${jobs.join(', ')}${v ? ` via ${v}` : ''}`).join('; ')})`;
}

/** A root pipeline loaded once per scan: whichever of the root's `detect` or an included file's check runs first loads it. */
const roots = new WeakMap<DetectContext, Map<string, { loaded?: Loaded; error?: unknown }>>();
function rootPipeline(root: string, ctx: DetectContext): { loaded?: Loaded; error?: unknown } {
  let memo = roots.get(ctx);
  if (!memo) roots.set(ctx, (memo = new Map()));
  let r = memo.get(root);
  if (!r) {
    r = {};
    const t = ctx.readFile(root);
    if (t !== undefined) {
      try { r.loaded = loadPipeline(root, t, ctx, (f, m) => ctx.warn?.(f, m)); } catch (error) { r.error = error; }
    }
    memo.set(root, r);
  }
  return r;
}

/** Files a root-level `.gitlab-ci.yml` includes are reported through that root, not on their own. */
function includedByRoot(path: string, ctx: DetectContext): boolean {
  if (ROOTS.includes(path)) return false;
  return ROOTS.some((r) => rootPipeline(r, ctx).loaded?.files.some((f) => f.file.path === path));
}

function detect(path: string, src: string, ctx: DetectContext): Finding[] {
  if (includedByRoot(path, ctx)) return [];
  let loaded: Loaded | undefined;
  // The root text comes from ctx.readFile, not `src`: equivalent, as the scan engine and the LSP serve the same text to both.
  if (ROOTS.includes(path)) {
    const r = rootPipeline(path, ctx);
    if (r.error !== undefined) throw r.error;
    loaded = r.loaded;
  }
  loaded ??= loadPipeline(path, src, ctx, (file, message) => ctx.warn?.(file, message));
  const pl = new Pipeline(loaded.top);
  const written = writtenRefs(loaded);
  const uses = new Map<Written, Use[]>();
  const topRefs = new Set<string>();
  const global = vars(pl.deref(loaded.top.m.get('variables'), topRefs, 0), new Map());
  const def = pl.deref(loaded.top.m.get('default'), topRefs, 0);
  const defaults = (k: string): Val | undefined =>
    (def?.t === 'map' ? def.m.get(k) : undefined) ?? pl.deref(loaded.top.m.get(k), topRefs, 0);
  /** Job variables over the inherited globals (`keep` filters which globals are inherited). */
  const jobEnv = (job: Val, keep: (name: string) => boolean): Map<string, string> =>
    expandAll(vars(job.t === 'map' ? job.m.get('variables') : undefined, new Map([...global].filter(([k]) => keep(k)))));

  for (const [name, v] of loaded.top.m) {
    if (name.startsWith('.') || RESERVED.has(name) || v.t !== 'map') continue;
    const r = pl.resolve(name);
    if (!r) continue;
    const job = r.val;
    const inh = job.m.get('inherit');
    // `inherit: { default: false | [keys], variables: false | [names] }`
    const inherits = (kind: 'default' | 'variables', k?: string): boolean => {
      const x = inh?.t === 'map' ? inh.m.get(kind) : undefined;
      if (x?.t === 'leaf') return x.value !== 'false';
      if (x?.t === 'seq') return k !== undefined && x.items.some((i) => i.t === 'leaf' && i.value === k);
      return true;
    };
    const env = jobEnv(job, (k) => inherits('variables', k));
    const use = (val: Val | undefined, kind: string): void => {
      const leaf = leafOf(val);
      if (!leaf) return;
      let w = written.get(leaf.node);
      if (!w) {
        // Written somewhere that is not an image key (e.g. a referenced variable): report it as this job's.
        w = { file: leaf.file, node: leaf.node, value: leaf.value, prefix: `${base(leaf.file.path)} job "${name}" ${kind}`, owner: { kind: 'job', name } };
        written.set(leaf.node, w);
      }
      const list = uses.get(w) ?? [];
      list.push({ job: name, via: via(w.owner, name, r), ref: expand(leaf.value, env) });
      uses.set(w, list);
    };
    use(job.m.get('image') ?? (inherits('default', 'image') ? defaults('image') : undefined), 'image');
    const services = job.m.get('services') ?? (inherits('default', 'services') ? defaults('services') : undefined);
    for (const s of services?.t === 'seq' ? services.items : []) use(s, 'service');
  }

  const out: { index: number; offset: number; findings: Finding[] }[] = [];
  for (const w of written.values()) {
    let list = uses.get(w);
    if (!list) {
      // Nothing uses it (a hidden template, an overridden job, an unused default): evaluate where it is written.
      const r = w.owner.kind === 'job' ? pl.resolve(w.owner.name) : undefined;
      list = [{ job: '', via: '', ref: expand(w.value, r ? jobEnv(r.val, () => true) : expandAll(global)) }];
    }
    const byRef = new Map<string, Use[]>();
    for (const u of list) byRef.set(u.ref, [...(byRef.get(u.ref) ?? []), u]);
    const at = { file: w.file.path, range: scalarRange(w.file.text, w.node) };
    for (const [ref, us] of byRef) {
      const suffix = usedBy(us);
      const findings = imageFindings(ref, at, w.prefix, 'gitlab-ci').map((f) => ({ ...f, context: f.context + suffix }));
      out.push({ index: w.file.index, offset: w.node.range?.[0] ?? 0, findings });
    }
  }
  for (const h of loaded.hints) {
    out.push({ index: h.file.index, offset: h.node.range?.[0] ?? 0, findings: [{
      detector: 'gitlab-ci', ecosystem: 'runtime', name: 'gitlab include', rawVersion: h.target, source: 'ci',
      file: h.file.path, range: scalarRange(h.file.text, h.node),
      context: `unresolved include ${h.kind} ${h.target}${h.extra ? ` ${h.extra}` : ''}; images defined there are not scanned`,
    }] });
  }
  return out.sort((a, b) => a.index - b.index || a.offset - b.offset).flatMap((e) => e.findings);
}

const gitlabCi: Detector = {
  id: 'gitlab-ci',
  globs: ['**/.gitlab-ci.yml', '**/.gitlab-ci.yaml', '**/.gitlab/ci/**/*.y?(a)ml'],
  examples: ['.gitlab-ci.yml', '.gitlab-ci.yaml', '.gitlab/ci/build.yml', 'sub/.gitlab-ci.yml'],
  detect: (file, ctx) => detect(file.path, file.text, ctx),
};

export const gitlabCiDetectors: Detector[] = [gitlabCi];
