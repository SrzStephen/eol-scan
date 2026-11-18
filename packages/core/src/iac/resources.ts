import table from './resources.json' with { type: 'json' };
import type { ExtendedSupport, Range } from '../types.js';

export type IacFormat = 'terraform' | 'cloudformation' | 'arm' | 'ansible';

/** A value as written in the source, with where it was written and how it was reached. */
export interface Value { text: string; range?: Range; file?: string; via?: string }
export type Getter = (path: string) => Value | Value[] | undefined;

export interface IacHit {
  product: string; version: string; raw: Value; attrPath: string;
  extendedSupport?: ExtendedSupport; extendedSupportReason?: string;
}

/** The resource a child (e.g. an AKS node pool) inherits its extended-support status from. */
export interface Parent { type: string; get: Getter; label: string }

interface Extended { attr: string; declined?: string[]; enrolled?: string[]; default?: ExtendedSupport; defaultReason?: string }
interface Row {
  attr: string; list?: boolean;
  product?: string; normalise?: string;
  by?: string; byDefault?: string; products?: Record<string, [string, string]>;
  prefix?: Record<string, [string, string]>;
  special?: 'beanstalk';
  extended?: Extended;
  extendedFrom?: 'parent';
}
type Rows = Row[] | string;

const NORMALISE: Record<string, (v: string) => string | undefined> = {
  asIs: (v) => v.trim() || undefined,
  major: (v) => /^(\d+)/.exec(v.trim())?.[1],
  majorMinor: (v) => {
    const m = /^(\d+)(?:\.(\d+))?/.exec(v.trim());
    return m ? (m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1]) : undefined;
  },
  /** `8.0.mysql_aurora.3.05.2` -> Aurora major `3`; MySQL 5.6/5.7/8.0 compatible lines map to 1/2/3. */
  auroraMysql: (v) => {
    const m = /^(\d+\.\d+)/.exec(v.trim());
    if (!m) return undefined;
    return ({ '5.6': '1', '5.7': '2', '8.0': '3' } as Record<string, string>)[m[1]!] ?? m[1];
  },
  /** App Service stacks: `18-lts`, `~18`, `v6.0`, `3.11`. */
  appStack: (v) => {
    const s = v.trim().replace(/^[~^]/, '').replace(/^v/i, '').replace(/-lts$/i, '').replace(/\.x$/i, '');
    return /^\d/.test(s) ? s : undefined;
  },
  /** App Service Java stacks: `17-java17`, `8-jre8`, `1.8` (Java 8). */
  javaStack: (v) => /^(?:1\.)?(\d+)/.exec(v.trim().replace(/^[~^]/, ''))?.[1],
  /** `netFrameworkVersion`: `v6.0` is .NET 6; `v4.0` is the classic CLR flag, not a .NET release. */
  dotnetCore: (v) => {
    const m = /^v?(\d+)\.(\d+)/i.exec(v.trim());
    return m && Number(m[1]) >= 5 ? `${m[1]}.${m[2]}` : undefined;
  },
};

const BEANSTALK_LANG: [RegExp, string][] = [
  [/\bCorretto (\d+)/, 'amazon-corretto'],
  [/\bPython (\d+\.\d+)/, 'python'],
  [/\bNode\.js (\d+)/, 'nodejs'],
  [/\bPHP (\d+\.\d+)/, 'php'],
  [/\bRuby (\d+\.\d+)/, 'ruby'],
  [/\bGo (\d+(?:\.\d+)?)/, 'go'],
  [/\.NET (\d+(?:\.\d+)?)/, 'dotnet'],
];

function beanstalk(text: string): { product: string; version: string }[] {
  const out: { product: string; version: string }[] = [];
  for (const [re, product] of BEANSTALK_LANG) {
    const m = re.exec(text);
    if (m) { out.push({ product, version: m[1]! }); break; }
  }
  const al = /Amazon Linux (\d{4}|2)\b/.exec(text);
  if (al) out.push({ product: 'amazon-linux', version: al[1]! });
  return out;
}

const first = (v: Value | Value[] | undefined): Value | undefined => (Array.isArray(v) ? v[0] : v);

function rowsFor(format: IacFormat, type: string): Row[] {
  const byFormat = (table as unknown as Record<string, Record<string, Rows>>)[format] ?? {};
  const r = byFormat[type];
  if (r === undefined) return [];
  if (typeof r === 'string') return (table.shared as unknown as Record<string, Row[]>)[r.slice(1)] ?? [];
  return r;
}

/** The table's spelling of a resource type; ARM and Bicep type names are case-insensitive. */
export function canonicalType(format: IacFormat, type: string): string {
  const want = type.toLowerCase();
  return Object.keys((table as unknown as Record<string, Record<string, Rows>>)[format] ?? {}).find((k) => k.toLowerCase() === want) ?? type;
}

export function hasResource(format: IacFormat, type: string): boolean {
  return rowsFor(format, type).length > 0;
}

/** Attribute paths the table reads for a resource type (used to limit what is read from state). */
export function attributesFor(format: IacFormat, type: string): string[] {
  const out = new Set<string>();
  for (const r of rowsFor(format, type)) {
    out.add(r.attr);
    if (r.by) out.add(r.by);
    if (r.extended) out.add(r.extended.attr);
  }
  return [...out];
}

function extendedOf(e: Extended | undefined, get: Getter): Pick<IacHit, 'extendedSupport' | 'extendedSupportReason'> {
  if (!e) return {};
  const v = first(get(e.attr))?.text.trim();
  if (v !== undefined && v !== '') {
    if (e.declined?.includes(v)) return { extendedSupport: 'declined', extendedSupportReason: `${e.attr} = ${v}` };
    if (e.enrolled?.includes(v)) return { extendedSupport: 'enrolled' };
    if (e.enrolled && !e.declined) return { extendedSupport: 'declined', extendedSupportReason: `${e.attr} = ${v}` };
    return {};
  }
  if (e.default === 'declined') return { extendedSupport: 'declined', extendedSupportReason: e.defaultReason ?? `${e.attr} not set` };
  if (e.default === 'enrolled') return { extendedSupport: 'enrolled' };
  return {};
}

/** True when a resource of this type takes its extended-support status from a parent; detectors then resolve one. */
export function inheritsExtended(format: IacFormat, type: string): boolean {
  return rowsFor(format, canonicalType(format, type)).some((r) => r.extendedFrom === 'parent');
}

function inheritedExtended(format: IacFormat, parent: Parent): Pick<IacHit, 'extendedSupport' | 'extendedSupportReason'> {
  const rule = rowsFor(format, canonicalType(format, parent.type)).find((r) => r.extended)?.extended;
  const ext = extendedOf(rule, parent.get);
  return ext.extendedSupportReason !== undefined ? { ...ext, extendedSupportReason: `${ext.extendedSupportReason} (from cluster ${parent.label})` } : ext;
}

export function matchResource(format: IacFormat, type: string, get: Getter, parent?: Parent): IacHit[] {
  const hits: IacHit[] = [];
  for (const row of rowsFor(format, type)) {
    const got = get(row.attr);
    if (got === undefined) continue;
    const values = Array.isArray(got) ? (row.list ? got : got.slice(0, 1)) : [got];
    const ext = row.extendedFrom === 'parent' ? (parent ? inheritedExtended(format, parent) : {}) : extendedOf(row.extended, get);
    for (const raw of values) {
      const candidates: { product: string; version: string | undefined }[] = [];
      if (row.special === 'beanstalk') {
        candidates.push(...beanstalk(raw.text));
      } else if (row.prefix) {
        for (const [p, [product, n]] of Object.entries(row.prefix)) {
          if (raw.text.toUpperCase().startsWith(p.toUpperCase())) candidates.push({ product, version: NORMALISE[n]!(raw.text.slice(p.length)) });
        }
      } else if (row.by && row.products) {
        const key = (first(get(row.by))?.text ?? row.byDefault)?.trim().toLowerCase();
        const pick = key !== undefined ? row.products[key] : undefined;
        if (pick) candidates.push({ product: pick[0], version: NORMALISE[pick[1]]!(raw.text) });
      } else if (row.product) {
        candidates.push({ product: row.product, version: NORMALISE[row.normalise ?? 'asIs']!(raw.text) });
      }
      for (const c of candidates) {
        if (c.version === undefined) continue;
        hits.push({ product: c.product, version: c.version, raw, attrPath: row.attr, ...ext });
      }
    }
  }
  return hits;
}

export interface ModuleMapping { source: string; type: string; inputs: Record<string, string[]> }

/** A well-known registry module, matched on its source with any registry host, `//subdir` and `?ref` removed. */
export function terraformModule(source: string): ModuleMapping | undefined {
  const s = source.replace(/^registry\.(?:terraform|opentofu)\.io\//, '').replace(/\/\/.*$/, '').replace(/\?.*$/, '');
  const mods = (table as unknown as { terraformModules: Record<string, { type: string; inputs: Record<string, string[]> } | string> }).terraformModules;
  const m = mods[s];
  return m && typeof m !== 'string' ? { source: s, ...m } : undefined;
}

/** Every product id the table can produce (for DETECTOR_PRODUCTS checks). */
export function tableProducts(): string[] {
  const out = new Set<string>(['python', 'nodejs', 'php', 'ruby', 'go', 'dotnet', 'amazon-corretto', 'amazon-linux']);
  const visit = (rows: Row[]): void => {
    for (const r of rows) {
      if (r.product) out.add(r.product);
      for (const [p] of Object.values(r.products ?? {})) out.add(p);
      for (const [p] of Object.values(r.prefix ?? {})) out.add(p);
    }
  };
  for (const [k, fmt] of Object.entries(table as unknown as Record<string, Record<string, Rows>>)) {
    if (k.startsWith('$') || k === 'terraformModules') continue;
    for (const rows of Object.values(fmt)) if (Array.isArray(rows)) visit(rows);
  }
  return [...out].sort();
}
