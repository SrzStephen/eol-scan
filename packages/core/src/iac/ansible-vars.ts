import YAML from 'yaml';
import type { Value } from './resources.js';
import { parseYamlDoc, scalarRange } from '../detectors/util/yaml.js';

/** A variable definition: the YAML node that holds its value and the file text it lives in. */
export interface VarDef { node: YAML.Node; file: string; text: string; via: string }
export type VarMap = Map<string, VarDef>;

/** Scalar text as written (numbers keep their source form, so `1.20` stays `1.20`). */
export function scalarText(n: unknown): string | undefined {
  return YAML.isScalar(n) && n.value !== null && n.value !== undefined && typeof n.value !== 'object'
    ? (typeof n.value === 'number' && typeof n.source === 'string' ? n.source : String(n.value))
    : undefined;
}

/** Top-level `key: value` pairs of a vars file or a `vars:` mapping. */
export function varsOf(map: unknown, file: string, text: string, via: string): VarMap {
  const out: VarMap = new Map();
  if (!YAML.isMap(map)) return out;
  for (const p of map.items) {
    if (YAML.isScalar(p.key) && YAML.isNode(p.value)) out.set(String(p.key.value), { node: p.value, file, text, via });
  }
  return out;
}

export function varsFile(path: string, text: string | undefined): VarMap {
  if (text === undefined) return new Map();
  try { return varsOf(parseYamlDoc(text)[0]?.contents, path, text, path); } catch { return new Map(); }
}

/** `{{ name }}` or `{{ name | default('x') }}`; nothing else is evaluated. */
const EXPR = /^\{\{\s*([A-Za-z_]\w*)\s*(?:\|\s*default\(\s*(?:'([^']*)'|"([^"]*)"|([\w.-]+))\s*\)\s*)?\}\}$/;

/**
 * Resolves a scalar as written (`at`: its own node and file text) against scopes ordered highest precedence
 * first. Literals resolve to themselves; an unresolvable expression gives undefined.
 */
export function resolveScalar(node: unknown, file: string, text: string, scopes: VarMap[], depth = 0): Value | undefined {
  const raw = scalarText(node);
  if (raw === undefined || !YAML.isScalar(node)) return undefined;
  const here = (t: string, via?: string): Value => ({ text: t, range: scalarRange(text, node), file, ...(via ? { via } : {}) });
  const t = raw.trim();
  if (!t.includes('{{')) return here(raw);
  const m = EXPR.exec(t);
  if (!m || depth > 5) return undefined;
  for (const scope of scopes) {
    const def = scope.get(m[1]!);
    if (!def) continue;
    const v = resolveScalar(def.node, def.file, def.text, scopes, depth + 1);
    if (v) return { ...v, via: v.via ?? def.via };
    return undefined;
  }
  const dflt = m[2] ?? m[3] ?? m[4];
  return dflt !== undefined && !dflt.includes('{{') ? here(dflt) : undefined;
}
