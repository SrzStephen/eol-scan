import type { Range } from '../../types.js';
import type { DetectContext } from '../types.js';
import { jsonEntries, type Entry } from './json-deps.js';
import { rangeAt } from './position.js';

export type ManifestKind = 'json-deps' | 'toml-deps' | 'gemfile' | 'requirements';

/** Dependency entries of a sibling package.json; undefined when absent or unparseable. */
export function jsonManifestDeps(ctx: DetectContext, manifestPath: string): Entry[] | undefined {
  const text = ctx.readFile(manifestPath);
  if (text === undefined) return undefined;
  try { return jsonEntries(text, ['dependencies', 'devDependencies']); } catch { return undefined; }
}

const norm = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, '-');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Range of the first line for which `test` returns a column span. */
function findLine(text: string, test: (line: string) => { start: number; len: number } | undefined): Range | undefined {
  let offset = 0;
  for (const raw of text.split('\n')) {
    const hit = test(raw.replace(/\r$/, ''));
    if (hit) return rangeAt(text, offset + hit.start, offset + hit.start + hit.len);
    offset += raw.length + 1;
  }
  return undefined;
}

function tomlAnchor(text: string, name: string): Range | undefined {
  const want = norm(name);
  let section = '';
  return findLine(text, (line) => {
    const h = /^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$/.exec(line);
    if (h) { section = h[1]!; return undefined; }
    if (/^tool\.poetry(\.group\.[^.]+)?\.(dev-)?dependencies$/.test(section)) {
      const m = /^(\s*)(["']?)([A-Za-z0-9_.-]+)\2\s*=/.exec(line);
      if (m && norm(m[3]!) === want) return { start: m[1]!.length + m[2]!.length, len: m[3]!.length };
    } else if (section === 'project' || section === 'project.optional-dependencies' || section === 'dependency-groups') {
      for (const m of line.matchAll(/(["'])([A-Za-z0-9_.-]+)(?=\s*(?:[[<>=!~;@(]|\1))/g)) {
        if (norm(m[2]!) === want) return { start: m.index! + 1, len: m[2]!.length };
      }
    }
    return undefined;
  });
}

function requirementsAnchor(text: string, name: string): Range | undefined {
  const want = norm(name);
  return findLine(text, (line) => {
    const m = /^(\s*)([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*==/.exec(line);
    return m && norm(m[2]!) === want ? { start: m[1]!.length, len: m[2]!.length } : undefined;
  });
}

function gemfileAnchor(text: string, name: string): Range | undefined {
  const re = new RegExp(`^\\s*gem\\s*\\(?\\s*(["'])${escapeRe(name)}\\1`);
  return findLine(text, (line) => (re.test(line) ? { start: line.indexOf(name, line.indexOf('gem')), len: name.length } : undefined));
}

/** Range of the dependency in the manifest (its version string for json-deps, its name otherwise), or undefined when it is not declared there. */
export function anchorInManifest(ctx: DetectContext, manifestPath: string, depName: string, kind: ManifestKind): Range | undefined {
  const text = ctx.readFile(manifestPath);
  if (text === undefined) return undefined;
  if (kind === 'toml-deps') return tomlAnchor(text, depName);
  if (kind === 'requirements') return requirementsAnchor(text, depName);
  if (kind === 'gemfile') return gemfileAnchor(text, depName);
  const e = jsonManifestDeps(ctx, manifestPath)?.find((x) => x.name === depName);
  return e ? rangeAt(text, e.start, e.end) : undefined;
}
