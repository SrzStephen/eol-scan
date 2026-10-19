import { findNodeAtLocation, parseTree, printParseErrorCode, type ParseError } from 'jsonc-parser';
import YAML from 'yaml';
import type { Range } from '../types.js';
import type { DetectContext, Detector, Finding, SourceFile } from './types.js';
import { anchorInManifest, jsonManifestDeps } from './util/manifest-anchor.js';
import { findOnLine, rangeAt } from './util/position.js';
import { parseYamlDoc, scalarRange } from './util/yaml.js';

const dirOf = (file: string): string => { const i = file.lastIndexOf('/'); return i < 0 ? '' : file.slice(0, i); };
const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** Drops pnpm peer suffixes: `15.2.10(rxjs@7.8.1)` and `1.0.0_peer@1`. */
const stripPeers = (v: string): string => v.replace(/\(.*$/, '').replace(/_.*$/, '');

function lockFinding(detector: string, file: SourceFile, ctx: DetectContext, name: string, raw: string, version: string,
  range: Range, manifest: string, entry: string): Finding {
  const f: Finding = {
    detector, ecosystem: 'npm', name, rawVersion: raw, version, source: 'lock', optional: true,
    file: file.path, range, context: `${file.path.split('/').pop()} ${entry} ${raw}`,
  };
  const anchor = anchorInManifest(ctx, manifest, name, 'json-deps');
  if (anchor) f.anchor = { file: manifest, range: anchor };
  return f;
}

/**
 * Direct dependencies of the sibling package.json, used to keep only direct lock entries. A workspaces root
 * lists few of its members' dependencies, so no filter applies there (undefined, as when the manifest is absent).
 */
function directDeps(ctx: DetectContext, manifest: string) {
  const text = ctx.readFile(manifest);
  if (text === undefined) return undefined;
  const root = parseTree(text);
  if (root?.type === 'object' && findNodeAtLocation(root, ['workspaces']) !== undefined) return undefined;
  return jsonManifestDeps(ctx, manifest);
}

function parseJson(text: string) {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (errors[0]) throw new Error(`Invalid JSON: ${printParseErrorCode(errors[0].error)}`);
  return root;
}

const packageLock: Detector = {
  id: 'package-lock', globs: ['**/package-lock.json', '**/npm-shrinkwrap.json'], examples: ['package-lock.json', 'npm-shrinkwrap.json'],
  detect(file, ctx) {
    const root = parseJson(file.text);
    if (!root || root.type !== 'object') return [];
    const manifest = join(dirOf(file.path), 'package.json');
    const direct = directDeps(ctx, manifest);
    const wanted = direct && new Set(direct.map((e) => e.name));
    const names: { name: string; path: (string | number)[]; label: string }[] = [];
    const packages = findNodeAtLocation(root, ['packages']);
    if (packages?.type === 'object') {
      for (const p of packages.children ?? []) {
        const key = p.children?.[0]?.value;
        const m = typeof key === 'string' ? /^node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key) : null;
        if (m) names.push({ name: m[1]!, path: ['packages', key as string, 'version'], label: key as string });
      }
    } else {
      const deps = findNodeAtLocation(root, ['dependencies']);
      for (const p of deps?.type === 'object' ? deps.children ?? [] : []) {
        const key = p.children?.[0]?.value;
        if (typeof key === 'string') names.push({ name: key, path: ['dependencies', key, 'version'], label: key });
      }
    }
    const out: Finding[] = [];
    for (const n of names) {
      if (wanted && !wanted.has(n.name)) continue;
      const v = findNodeAtLocation(root, n.path);
      if (!v || v.type !== 'string' || !/^\d/.test(v.value as string)) continue;
      const version = v.value as string;
      out.push(lockFinding('package-lock', file, ctx, n.name, version, version,
        rangeAt(file.text, v.offset + 1, v.offset + v.length - 1), manifest, n.label));
    }
    return out;
  },
};

/** Package name of a yarn spec such as `@angular/core@npm:^15.0.0`, with the range after it. */
function splitSpec(spec: string): { name: string; range: string } | undefined {
  const at = spec.indexOf('@', 1);
  return at < 0 ? undefined : { name: spec.slice(0, at), range: spec.slice(at + 1) };
}

const yarnLock: Detector = {
  id: 'yarn-lock', globs: ['**/yarn.lock'], examples: ['yarn.lock'],
  detect(file, ctx) {
    const manifest = join(dirOf(file.path), 'package.json');
    const direct = directDeps(ctx, manifest);
    const lines = file.text.split('\n').map((l) => l.replace(/\r$/, ''));
    const out: Finding[] = [];
    for (let i = 0; i < lines.length; i++) {
      const head = lines[i]!;
      if (head === '' || /^\s/.test(head) || head.startsWith('#') || !head.endsWith(':')) continue;
      const specs = head.slice(0, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
      const parsed = specs.map(splitSpec).filter((s): s is { name: string; range: string } => s !== undefined);
      const first = parsed[0];
      if (!first || parsed.some((s) => s.range.startsWith('workspace:'))) continue;
      let raw: string | undefined;
      let line = -1;
      for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]!); j++) {
        const m = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(lines[j]!);
        if (m) { raw = m[1]; line = j; break; }
      }
      if (raw === undefined) continue;
      if (direct) {
        const dep = direct.find((e) => e.name === first.name);
        if (!dep || !parsed.some((s) => s.range === dep.raw || s.range === `npm:${dep.raw}`)) continue;
      }
      const range = findOnLine(file.text, line, raw);
      if (!range) continue;
      out.push(lockFinding('yarn-lock', file, ctx, first.name, raw, raw, range, manifest, first.name));
    }
    return out;
  },
};

const pnpmLock: Detector = {
  id: 'pnpm-lock', globs: ['**/pnpm-lock.yaml'], examples: ['pnpm-lock.yaml'],
  detect(file, ctx) {
    const doc = parseYamlDoc(file.text)[0];
    if (!doc) return [];
    const importers: [string, unknown][] = [];
    const imp = doc.get('importers', true);
    if (YAML.isMap(imp)) {
      for (const p of imp.items) importers.push([String(YAML.isScalar(p.key) ? p.key.value : p.key), p.value]);
    } else {
      importers.push(['.', doc.contents]); // lockfile v5/v6: the root importer is the document itself
    }
    const out: Finding[] = [];
    for (const [importer, node] of importers) {
      if (!YAML.isMap(node)) continue;
      const manifest = join(importer === '.' ? dirOf(file.path) : join(dirOf(file.path), importer), 'package.json');
      for (const section of ['dependencies', 'devDependencies']) {
        const deps = node.get(section, true);
        if (!YAML.isMap(deps)) continue;
        for (const p of deps.items) {
          if (!YAML.isScalar(p.key)) continue;
          const name = String(p.key.value);
          const v = YAML.isMap(p.value) ? p.value.get('version', true) : p.value;
          if (!YAML.isScalar(v) || typeof v.value !== 'string' || !v.range) continue;
          const raw = v.value;
          const version = stripPeers(raw);
          if (!/^\d/.test(version)) continue; // link:, file:, alias and git references
          const r = scalarRange(file.text, v);
          out.push(lockFinding('pnpm-lock', file, ctx, name, raw, version, r, manifest, `${importer} ${section}.${name}`));
        }
      }
    }
    return out;
  },
};

export const jsLockfileDetectors: Detector[] = [packageLock, yarnLock, pnpmLock];
