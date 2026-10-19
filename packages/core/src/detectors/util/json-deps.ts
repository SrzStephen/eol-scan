import { parseTree, printParseErrorCode, type Node, type ParseError } from 'jsonc-parser';
import type { Finding, SourceFile } from '../types.js';
import { rangeAt } from './position.js';
import { lowerBound, type RangeFlavor } from '../../ranges.js';

export interface Entry { section: string; name: string; raw: string; start: number; end: number }

/** String-valued members of the top-level object sections `sections`, with offsets of the string contents. */
export function jsonEntries(text: string, sections: string[]): Entry[] {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (errors[0]) throw new Error(`Invalid JSON: ${printParseErrorCode(errors[0].error)}`);
  if (!root || root.type !== 'object') return [];
  const out: Entry[] = [];
  for (const section of sections) {
    const sec = root.children?.find((p) => p.children?.[0]?.value === section)?.children?.[1];
    if (!sec || sec.type !== 'object') continue;
    for (const prop of sec.children ?? []) {
      const [k, v] = prop.children as [Node, Node | undefined];
      if (!v || v.type !== 'string' || typeof k.value !== 'string') continue;
      out.push({ section, name: k.value, raw: v.value as string, start: v.offset + 1, end: v.offset + v.length - 1 });
    }
  }
  return out;
}

export function rangeFinding(detector: string, file: SourceFile, e: Entry, flavor: RangeFlavor,
  kind: { ecosystem: Finding['ecosystem']; product?: string; name?: string }, base: string): Finding {
  const version = lowerBound(e.raw, flavor);
  const f: Finding = {
    detector, ecosystem: kind.ecosystem, name: kind.name ?? e.name, rawVersion: e.raw, source: 'range', file: file.path,
    range: rangeAt(file.text, e.start, e.end), context: `${base} ${e.section}.${e.name} ${e.raw}`,
  };
  if (kind.product) f.product = kind.product; else f.optional = true;
  if (version !== undefined) f.version = version;
  return f;
}
