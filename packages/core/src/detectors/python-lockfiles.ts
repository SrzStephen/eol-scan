import { findNodeAtLocation, parseTree, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import type { Range } from '../types.js';
import type { DetectContext, Detector, Finding, SourceFile } from './types.js';
import { anchorInManifest } from './util/manifest-anchor.js';
import { findOnLine, rangeAt } from './util/position.js';

const dirOf = (file: string): string => { const i = file.lastIndexOf('/'); return i < 0 ? '' : file.slice(0, i); };
const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** Anchor in pyproject.toml first, then a sibling requirements.txt. */
function pyAnchor(ctx: DetectContext, file: SourceFile, name: string): Finding['anchor'] {
  const dir = dirOf(file.path);
  const candidates: [string, 'toml-deps' | 'requirements'][] = [[join(dir, 'pyproject.toml'), 'toml-deps'], [join(dir, 'requirements.txt'), 'requirements']];
  for (const [path, kind] of candidates) {
    const range = anchorInManifest(ctx, path, name, kind);
    if (range) return { file: path, range };
  }
  return undefined;
}

function lockFinding(detector: string, file: SourceFile, ctx: DetectContext, name: string, version: string, range: Range, entry: string): Finding {
  const f: Finding = {
    detector, ecosystem: 'pypi', name, rawVersion: version, version, source: 'lock', optional: true,
    file: file.path, range, context: `${file.path.split('/').pop()} ${entry} ${version}`,
  };
  const anchor = pyAnchor(ctx, file, name);
  if (anchor) f.anchor = anchor;
  return f;
}

/** [[package]] tables of a uv.lock / poetry.lock, with the line of each name and version. */
function tomlLock(detector: string): Detector['detect'] {
  return (file, ctx) => {
    const doc = parseToml(file.text) as { package?: { name?: unknown; version?: unknown; source?: unknown }[] };
    const pkgs = Array.isArray(doc.package) ? doc.package : [];
    const lines = file.text.split('\n').map((l) => l.replace(/\r$/, ''));
    const blocks: { name?: string; version?: string; versionLine: number }[] = [];
    let cur: (typeof blocks)[number] | undefined;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (/^\s*\[\[\s*package\s*\]\]/.test(l)) { cur = { versionLine: -1 }; blocks.push(cur); continue; }
      if (/^\s*\[/.test(l)) { cur = undefined; continue; }
      if (!cur) continue;
      const n = /^name\s*=\s*"([^"]*)"/.exec(l);
      if (n) cur.name = n[1]!;
      const v = /^version\s*=\s*"([^"]*)"/.exec(l);
      if (v) { cur.version = v[1]!; cur.versionLine = i; }
    }
    const out: Finding[] = [];
    pkgs.forEach((p, idx) => {
      const b = blocks[idx];
      if (!b || typeof p.name !== 'string' || typeof p.version !== 'string' || b.versionLine < 0) return;
      const src = p.source;
      if (src && typeof src === 'object' && ('editable' in src || 'virtual' in src || 'directory' in src || 'git' in src || 'path' in src)) return;
      if (!/^\d/.test(p.version)) return;
      const range = findOnLine(file.text, b.versionLine, p.version);
      if (range) out.push(lockFinding(detector, file, ctx, p.name, p.version, range, p.name));
    });
    return out;
  };
}

function parseJson(text: string) {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (errors[0]) throw new Error(`Invalid JSON: ${printParseErrorCode(errors[0].error)}`);
  return root;
}

const pipfileLock: Detector = {
  id: 'pipfile-lock', globs: ['**/Pipfile.lock'], examples: ['Pipfile.lock'],
  detect(file, ctx) {
    const root = parseJson(file.text);
    if (!root || root.type !== 'object') return [];
    const out: Finding[] = [];
    const py = findNodeAtLocation(root, ['_meta', 'requires', 'python_version']);
    if (py && py.type === 'string' && /^\d/.test(py.value as string)) {
      const v = py.value as string;
      out.push({
        detector: 'pipfile-lock', ecosystem: 'runtime', name: 'python', product: 'python', rawVersion: v, version: v, source: 'lock',
        file: file.path, range: rangeAt(file.text, py.offset + 1, py.offset + py.length - 1), context: `Pipfile.lock python_version ${v}`,
      });
    }
    for (const section of ['default', 'develop']) {
      const node = findNodeAtLocation(root, [section]);
      if (node?.type !== 'object') continue;
      for (const p of node.children ?? []) {
        const name = p.children?.[0]?.value;
        if (typeof name !== 'string') continue;
        const v = findNodeAtLocation(root, [section, name, 'version']);
        const m = v?.type === 'string' ? /^==\s*(\d[^\s,;]*)$/.exec(v.value as string) : null;
        if (!v || !m) continue;
        out.push(lockFinding('pipfile-lock', file, ctx, name, m[1]!,
          rangeAt(file.text, v.offset + 1 + (v.value as string).indexOf(m[1]!), v.offset + v.length - 1), `${section}.${name}`));
      }
    }
    return out;
  },
};

const requirements: Detector = {
  id: 'requirements', globs: ['**/requirements*.txt'], examples: ['requirements.txt', 'requirements-dev.txt'],
  detect(file) {
    const out: Finding[] = [];
    const lines = file.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.replace(/\r$/, '');
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*===?\s*(\d[\w.!+]*)(?=\s|;|,|#|$)/.exec(line);
      if (!m) continue;
      const range = findOnLine(file.text, i, m[2]!, m[0].length - m[2]!.length);
      if (!range) continue;
      out.push({
        detector: 'requirements', ecosystem: 'pypi', name: m[1]!, rawVersion: m[2]!, version: m[2]!, source: 'lock', optional: true,
        file: file.path, range, context: `${file.path.split('/').pop()} ${m[1]}==${m[2]}`,
      });
    }
    return out;
  },
};

export const pythonLockfileDetectors: Detector[] = [
  { id: 'uv-lock', globs: ['**/uv.lock'], examples: ['uv.lock'], detect: tomlLock('uv-lock') },
  { id: 'poetry-lock', globs: ['**/poetry.lock'], examples: ['poetry.lock'], detect: tomlLock('poetry-lock') },
  pipfileLock,
  requirements,
];
