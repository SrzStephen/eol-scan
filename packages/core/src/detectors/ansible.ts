import picomatch from 'picomatch';
import YAML from 'yaml';
import { hasResource, matchResource, type IacHit, type Value } from '../iac/resources.js';
import { resolveScalar, scalarText, varsFile, varsOf, type VarMap } from '../iac/ansible-vars.js';
import tableJson from '../iac/resources.json' with { type: 'json' };
import { lowerBound } from '../ranges.js';
import type { Range } from '../types.js';
import { imageFindings } from './image-ref.js';
import type { DetectContext, Detector, Finding, SourceFile } from './types.js';
import { parseYamlDoc, scalarRange } from './util/yaml.js';

const CONVENTIONS = picomatch([
  '**/playbooks/**/*.{yml,yaml}', '**/roles/*/{tasks,handlers}/**/*.{yml,yaml}', '**/site.{yml,yaml}', '**/playbook*.{yml,yaml}',
], { dot: true });
const RUNTIME = /(?:^|\/)meta\/runtime\.ya?ml$/;
const PLAY_KEYS = ['tasks', 'roles', 'pre_tasks', 'post_tasks'];

/** FQCN of every module in the ansible table, indexed by its short name too. */
const TABLE_MODULES = Object.keys((tableJson as unknown as { ansible: Record<string, unknown> }).ansible);
const SHORT = new Map<string, string>(TABLE_MODULES.map((m) => [m.slice(m.lastIndexOf('.') + 1), m]));
const IMAGE_MODULES = new Map<string, string>([
  ['community.docker.docker_container', 'image'], ['containers.podman.podman_container', 'image'], ['community.docker.docker_image', 'name'],
  ['docker_container', 'image'], ['podman_container', 'image'], ['docker_image', 'name'],
]);
const K8S = new Set(['kubernetes.core.k8s', 'k8s']);

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (d: string, n: string): string => (d ? `${d}/${n}` : n);
const FQCN = /^[a-z_]\w*\.[a-z_]\w*\.[a-z_]\w*$/;

function ancestors(dir: string): string[] {
  const out = [''];
  let cur = '';
  for (const seg of dir === '' ? [] : dir.split('/')) { cur = join(cur, seg); out.push(cur); }
  return out; // root first
}

function isSniffable(doc: YAML.Document.Parsed): boolean {
  const c = doc.contents;
  if (!YAML.isSeq(c)) return false;
  return c.items.some((it) => {
    if (!YAML.isMap(it)) return false;
    const keys = it.items.map((p) => (YAML.isScalar(p.key) ? String(p.key.value) : ''));
    return (keys.includes('hosts') && keys.some((k) => PLAY_KEYS.includes(k))) || keys.some((k) => FQCN.test(k));
  });
}

interface Layer { vars: VarMap; play: boolean }

/** Variable scopes, highest precedence first, for a node reached under `layers` (outermost first). */
function scopesFor(layers: Layer[], roleVars: VarMap, groupVars: VarMap[], defaults: VarMap): VarMap[] {
  const inner = layers.filter((l) => !l.play).map((l) => l.vars).reverse();
  const play = layers.filter((l) => l.play).map((l) => l.vars).reverse();
  return [...inner, roleVars, ...play, ...groupVars, defaults];
}

function lookup(map: YAML.YAMLMap, path: string): YAML.Node | undefined {
  let cur: unknown = map;
  for (const seg of path.split('.')) {
    if (!YAML.isMap(cur)) return undefined;
    cur = cur.get(seg, true);
  }
  return YAML.isNode(cur) ? cur : undefined;
}

/** `frameworks.<name>` reads the `version` of the `frameworks` entry called `<name>`. */
function frameworkVersion(params: YAML.YAMLMap, name: string): YAML.Node | undefined {
  const list = params.get('frameworks', true);
  if (!YAML.isSeq(list)) return undefined;
  for (const it of list.items) {
    if (YAML.isMap(it) && scalarText(it.get('name', true)) === name) {
      const v = it.get('version', true);
      return YAML.isNode(v) ? v : undefined;
    }
  }
  return undefined;
}

function roleDirOf(path: string): string | undefined {
  const segs = path.split('/');
  const i = segs.findIndex((s, k) => s === 'roles' && segs[k + 2] !== undefined && /^(tasks|handlers)$/.test(segs[k + 2]!));
  return i >= 0 ? segs.slice(0, i + 2).join('/') : undefined;
}

/** Per scan run (the context object is created per run): directory -> has ansible.cfg. */
const CFG = new WeakMap<DetectContext, Map<string, boolean>>();
function hasCfg(ctx: DetectContext, d: string): boolean {
  let m = CFG.get(ctx);
  if (!m) CFG.set(ctx, (m = new Map()));
  let v = m.get(d);
  if (v === undefined) m.set(d, (v = ctx.readFile(join(d, 'ansible.cfg')) !== undefined));
  return v;
}

function detect(file: SourceFile, ctx: DetectContext): Finding[] {
  if (RUNTIME.test(file.path)) return runtimeFinding(file);
  const conventional = CONVENTIONS(file.path);
  if (!conventional && !ancestors(dirOf(file.path)).some((d) => hasCfg(ctx, d))) return [];
  let docs: YAML.Document.Parsed[];
  try { docs = parseYamlDoc(file.text); } catch { return []; }
  if (!conventional && !docs.some(isSniffable)) return [];

  const dir = dirOf(file.path);
  const roleDir = roleDirOf(file.path);
  const defaults = roleDir ? firstFile(ctx, [join(roleDir, 'defaults/main.yml'), join(roleDir, 'defaults/main.yaml')]) : new Map();
  const roleVars = roleDir ? firstFile(ctx, [join(roleDir, 'vars/main.yml'), join(roleDir, 'vars/main.yaml')]) : new Map();
  const groupVars = groupVarsAll(ctx, dir);

  const out: Finding[] = [];
  const task = (module: string, params: YAML.YAMLMap, layers: Layer[]): void => {
    const scopes = scopesFor(layers, roleVars, groupVars, defaults);
    const canon = hasResource('ansible', module) ? module : SHORT.get(module);
    if (canon && hasResource('ansible', canon)) tableFindings(canon, module, params, scopes, file, out);
    const imageParam = IMAGE_MODULES.get(module);
    if (imageParam) imageModule(module, imageParam, params, scopes, file, out);
    else if (K8S.has(module)) {
      const def = params.get('definition', true);
      if (YAML.isNode(def)) k8sImages(def, module, scopes, file, out);
    }
  };

  const visit = (node: unknown, layers: Layer[]): void => {
    if (YAML.isSeq(node)) { for (const it of node.items) visit(it, layers); return; }
    if (!YAML.isMap(node)) return;
    const own = node.get('vars', true);
    const here = YAML.isMap(own) ? [...layers, { vars: varsOf(own, file.path, file.text, node.has('hosts') ? 'play vars' : 'task vars'), play: node.has('hosts') }] : layers;
    for (const p of node.items) {
      const key = YAML.isScalar(p.key) ? String(p.key.value) : '';
      if (key === 'vars') continue;
      if ((hasResource('ansible', key) || SHORT.has(key) || IMAGE_MODULES.has(key) || K8S.has(key)) && YAML.isMap(p.value)) task(key, p.value, here);
      else visit(p.value, here);
    }
  };
  for (const d of docs) visit(d.contents, []);
  return out;
}

function firstFile(ctx: DetectContext, paths: string[]): VarMap {
  for (const p of paths) {
    const t = ctx.readFile(p);
    if (t !== undefined) return varsFile(p, t);
  }
  return new Map();
}

/** `group_vars/all.yml` and `group_vars/all/*.yml` in the file's directory and each parent; nearer wins. */
function groupVarsAll(ctx: DetectContext, dir: string): VarMap[] {
  const out: VarMap[] = [];
  for (const d of ancestors(dir).reverse()) { // nearest first = highest precedence first
    const merged: VarMap = new Map();
    const names = (ctx.listDir?.(join(d, 'group_vars/all')) ?? []).filter((n) => /\.ya?ml$/.test(n)).sort();
    for (const n of names) for (const [k, v] of varsFile(join(d, `group_vars/all/${n}`), ctx.readFile(join(d, `group_vars/all/${n}`)))) merged.set(k, v);
    for (const p of [join(d, 'group_vars/all.yml'), join(d, 'group_vars/all.yaml')]) {
      for (const [k, v] of varsFile(p, ctx.readFile(p))) if (!merged.has(k)) merged.set(k, v);
    }
    if (merged.size) out.push(merged);
  }
  return out;
}

function tableFindings(canon: string, written: string, params: YAML.YAMLMap, scopes: VarMap[], file: SourceFile, out: Finding[]): void {
  const anchors = new Map<string, Range>();
  const get = (path: string): Value | undefined => {
    const node = path.startsWith('frameworks.') ? frameworkVersion(params, path.slice('frameworks.'.length)) : lookup(params, path);
    if (!node || !YAML.isScalar(node)) return undefined;
    const v = resolveScalar(node, file.path, file.text, scopes);
    if (v) anchors.set(path, scalarRange(file.text, node));
    return v;
  };
  for (const hit of matchResource('ansible', canon, get)) out.push(iacFinding(hit, file.path, anchors.get(hit.attrPath), `${written} ${hit.attrPath}`));
}

const same = (a: Range, b: Range): boolean =>
  a.start.line === b.start.line && a.start.character === b.start.character && a.end.line === b.end.line && a.end.character === b.end.character;

function iacFinding(hit: IacHit, anchorFile: string, anchor: Range | undefined, label: string): Finding {
  const raw = hit.raw;
  const f: Finding = {
    detector: 'ansible', ecosystem: 'runtime', name: hit.product, product: hit.product, version: hit.version,
    rawVersion: raw.text, source: 'iac', file: raw.file ?? anchorFile, range: raw.range!,
    context: `${label} ${raw.text}${raw.via ? ` (${raw.via})` : ''}`,
  };
  if (anchor && (f.file !== anchorFile || !same(f.range, anchor))) f.anchor = { file: anchorFile, range: anchor };
  if (hit.extendedSupport) f.extendedSupport = hit.extendedSupport;
  if (hit.extendedSupportReason) f.extendedSupportReason = hit.extendedSupportReason;
  return f;
}

function imageModule(module: string, param: string, params: YAML.YAMLMap, scopes: VarMap[], file: SourceFile, out: Finding[]): void {
  const node = params.get(param, true);
  const v = YAML.isScalar(node) ? resolveScalar(node, file.path, file.text, scopes) : undefined;
  if (!v || v.text.includes('{{')) return;
  let ref = v.text;
  let at = { file: v.file ?? file.path, range: v.range! };
  if (param === 'name' && !/[:@]/.test(ref.slice(ref.lastIndexOf('/') + 1))) { // docker_image keeps the tag in its own parameter
    const tagNode = params.get('tag', true);
    const tag = YAML.isScalar(tagNode) ? resolveScalar(tagNode, file.path, file.text, scopes) : undefined;
    if (tag && !tag.text.includes('{{')) { ref = `${ref}:${tag.text}`; at = { file: tag.file ?? file.path, range: tag.range! }; }
  }
  out.push(...imageFindings(ref, at, `${module} ${param}`, 'ansible'));
}

function k8sImages(def: YAML.Node, module: string, scopes: VarMap[], file: SourceFile, out: Finding[]): void {
  const walk = (n: unknown): void => {
    if (YAML.isSeq(n)) { for (const it of n.items) walk(it); return; }
    if (!YAML.isMap(n)) return;
    for (const p of n.items) {
      if (YAML.isScalar(p.key) && p.key.value === 'image' && YAML.isScalar(p.value)) {
        const v = resolveScalar(p.value, file.path, file.text, scopes);
        if (v && !v.text.includes('{{')) out.push(...imageFindings(v.text, { file: v.file ?? file.path, range: v.range! }, `${module} image`, 'ansible'));
      } else walk(p.value);
    }
  };
  walk(def);
}

function runtimeFinding(file: SourceFile): Finding[] {
  let doc: YAML.Document.Parsed | undefined;
  try { doc = parseYamlDoc(file.text)[0]; } catch { return []; }
  const node = YAML.isMap(doc?.contents) ? doc!.contents.get('requires_ansible', true) : undefined;
  const raw = scalarText(node);
  if (raw === undefined || !YAML.isScalar(node)) return [];
  const f: Finding = {
    detector: 'ansible', ecosystem: 'runtime', name: 'ansible-core', product: 'ansible-core', rawVersion: raw, source: 'range',
    file: file.path, range: scalarRange(file.text, node), context: `${file.path} requires_ansible ${raw}`,
  };
  const lb = lowerBound(raw, 'pep440');
  const mm = lb ? /^(\d+\.\d+)/.exec(lb)?.[1] : undefined;
  if (mm) f.version = mm;
  return [f];
}

export const ansibleDetectors: Detector[] = [{
  id: 'ansible',
  globs: [
    '**/playbooks/**/*.y?(a)ml', '**/roles/*/{tasks,handlers}/**/*.y?(a)ml', '**/site.y?(a)ml', '**/playbook*.y?(a)ml',
    '**/meta/runtime.y?(a)ml', '**/*.y?(a)ml',
  ],
  examples: ['playbooks/db.yml', 'roles/db/tasks/main.yml', 'roles/db/handlers/restart.yaml', 'site.yml', 'playbook-prod.yml', 'collection/meta/runtime.yml', 'ops/deploy.yml'],
  detect,
}];
