import type { Range } from '../../types.js';
import { rangeAt } from './position.js';

/**
 * A small Bicep / .bicepparam reader: enough structure to find `resource` declarations, their nested
 * property objects, and `param`/`var` literals. Expressions it does not understand become `opaque`.
 * Comments, strings (including `${}` interpolation and `'''` multi-line) never affect brace depth.
 */
export type BNode =
  | { kind: 'str'; text: string; range: Range; interpolated: boolean }
  | { kind: 'num'; text: string; range: Range }
  | { kind: 'ref'; name: string; range: Range }
  | { kind: 'obj'; props: Map<string, BNode> }
  | { kind: 'arr'; items: BNode[] }
  | { kind: 'opaque'; range: Range };

export interface BicepResource { symbol: string; type: string; existing: boolean; body: BNode | undefined; nested: BicepResource[] }
export interface BicepModel {
  params: Map<string, { value?: BNode; range: Range }>;
  vars: Map<string, BNode>;
  resources: BicepResource[];
  /** `using './main.bicep'` of a .bicepparam file. */
  using?: string;
}

interface Tok { t: 'id' | 'str' | 'num' | 'p'; v: string; start: number; end: number; nl: boolean; interp?: boolean }

function tokenise(text: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let nl = true;
  const n = text.length;
  /** Skips an interpolation body `{ ... }` starting after `${`, honouring nested strings. Returns the index after `}`. */
  const skipInterp = (from: number): number => {
    let depth = 1;
    let j = from;
    while (j < n && depth > 0) {
      const c = text[j]!;
      if (c === "'") j = skipString(j).end;
      else { if (c === '{') depth++; else if (c === '}') depth--; j++; }
    }
    return j;
  };
  const skipString = (from: number): { end: number; interp: boolean; value: string; innerEnd: number } => {
    if (text.startsWith("'''", from)) {
      const close = text.indexOf("'''", from + 3);
      const end = close === -1 ? n : close;
      return { end: close === -1 ? n : close + 3, interp: false, value: text.slice(from + 3, end), innerEnd: end };
    }
    let j = from + 1;
    let interp = false;
    let value = '';
    while (j < n) {
      const c = text[j]!;
      if (c === '\\') { value += text[j + 1] ?? ''; j += 2; continue; }
      if (c === "'") return { end: j + 1, interp, value, innerEnd: j };
      if (c === '\n') return { end: j, interp, value, innerEnd: j }; // unterminated
      if (c === '$' && text[j + 1] === '{') { interp = true; j = skipInterp(j + 2); continue; }
      value += c; j++;
    }
    return { end: n, interp, value, innerEnd: n };
  };
  while (i < n) {
    const c = text[i]!;
    if (c === '\n') { nl = true; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const stop = close === -1 ? n : close + 2;
      if (text.slice(i, stop).includes('\n')) nl = true;
      i = stop; continue;
    }
    if (c === "'") {
      const s = skipString(i);
      const quote = text.startsWith("'''", i) ? 3 : 1;
      toks.push({ t: 'str', v: s.value, start: i + quote, end: s.innerEnd, nl, interp: s.interp });
      i = s.end; nl = false; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w]/.test(text[j]!)) j++;
      toks.push({ t: 'id', v: text.slice(i, j), start: i, end: j, nl }); i = j; nl = false; continue;
    }
    if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\d.]/.test(text[j]!)) j++;
      toks.push({ t: 'num', v: text.slice(i, j), start: i, end: j, nl }); i = j; nl = false; continue;
    }
    toks.push({ t: 'p', v: c, start: i, end: i + 1, nl }); i++; nl = false;
  }
  return toks;
}

const OPEN = new Set(['{', '[', '(']);
const CLOSE = new Set(['}', ']', ')']);
const KEYWORDS = new Set(['param', 'var', 'resource', 'module', 'output', 'metadata', 'targetScope', 'type', 'func', 'import', 'using', 'extension', 'test']);
const CONTINUES = new Set(['?', ':', '.', '+', '-', '*', '/', '%', '&', '|', '=', '!', '<', '>']);

export function parseBicep(text: string): BicepModel {
  const toks = tokenise(text);
  let p = 0;
  const model: BicepModel = { params: new Map(), vars: new Map(), resources: [] };
  const range = (a: number, b: number): Range => rangeAt(text, a, b);
  const peek = (o = 0): Tok | undefined => toks[p + o];
  const isP = (t: Tok | undefined, v: string): boolean => t?.t === 'p' && t.v === v;

  /** Consumes the rest of an expression that began before `p`: stops at a depth-0 `,`, closer, or new line. */
  const skipRest = (): void => {
    let depth = 0;
    while (p < toks.length) {
      const t = toks[p]!;
      if (depth === 0) {
        if (t.t === 'p' && (t.v === ',' || CLOSE.has(t.v))) return;
        if (t.nl && !(t.t === 'p' && CONTINUES.has(t.v))) return;
      }
      if (t.t === 'p' && OPEN.has(t.v)) depth++;
      else if (t.t === 'p' && CLOSE.has(t.v)) depth--;
      p++;
    }
  };

  const endsHere = (): boolean => {
    const t = peek();
    if (!t) return true;
    if (t.t === 'p' && (t.v === ',' || CLOSE.has(t.v))) return true;
    if (t.nl && !(t.t === 'p' && CONTINUES.has(t.v))) return true;
    return false;
  };

  const opaqueFrom = (start: number): BNode => {
    skipRest();
    const last = toks[Math.max(p - 1, 0)];
    return { kind: 'opaque', range: range(toks[start]?.start ?? 0, last?.end ?? 0) };
  };

  /** Skips a balanced group starting at an opener at `p`. */
  const skipGroup = (): void => {
    let depth = 0;
    while (p < toks.length) {
      const t = toks[p++]!;
      if (t.t === 'p' && OPEN.has(t.v)) depth++;
      else if (t.t === 'p' && CLOSE.has(t.v)) { depth--; if (depth <= 0) return; }
    }
  };

  const parseObject = (nested?: BicepResource[], parentType?: string): BNode => {
    p++; // {
    const props = new Map<string, BNode>();
    while (p < toks.length && !isP(peek(), '}')) {
      const k = peek()!;
      if (k.t === 'p' && k.v === ',') { p++; continue; }
      if (k.t === 'id' && k.v === 'resource' && peek(1)?.t === 'id' && peek(2)?.t === 'str') {
        const r = parseResource(parentType);
        if (r) nested?.push(r);
        continue;
      }
      if ((k.t === 'id' || k.t === 'str') && isP(peek(1), ':')) {
        p += 2;
        const v = parseValue();
        if (!props.has(k.v)) props.set(k.v, v);
        continue;
      }
      // `...spread`, decorators or anything unexpected: skip one token, or a whole group
      if (k.t === 'p' && OPEN.has(k.v)) skipGroup(); else p++;
    }
    p++; // }
    return { kind: 'obj', props };
  };

  const parseValue = (nestedSink?: BicepResource[], parentType?: string): BNode => {
    const start = p;
    const t = peek();
    if (!t) return { kind: 'opaque', range: range(text.length, text.length) };
    let node: BNode;
    if (t.t === 'str') { p++; node = { kind: 'str', text: t.v, range: range(t.start, t.end), interpolated: t.interp === true }; }
    else if (t.t === 'num') { p++; node = { kind: 'num', text: t.v, range: range(t.start, t.end) }; }
    else if (t.t === 'id' && t.v !== 'if' && t.v !== 'for') {
      p++;
      node = { kind: 'ref', name: t.v, range: range(t.start, t.end) };
    } else if (isP(t, '{')) node = parseObject(nestedSink, parentType);
    else if (isP(t, '[')) {
      if (peek(1)?.t === 'id' && peek(1)!.v === 'for') {
        // [for x in xs: { ... }] : analyse the body once
        p++;
        let depth = 0;
        while (p < toks.length) {
          const c = toks[p]!;
          if (c.t === 'p' && OPEN.has(c.v)) depth++;
          else if (c.t === 'p' && CLOSE.has(c.v)) { if (depth === 0) break; depth--; }
          else if (depth === 0 && c.t === 'p' && c.v === ':') { p++; break; }
          p++;
        }
        node = isP(peek(), '{') || peek()?.v === 'if' ? parseValue(nestedSink, parentType) : { kind: 'opaque', range: range(t.start, t.end) };
        while (p < toks.length && !isP(peek(), ']')) p++;
        p++;
        return node;
      }
      p++;
      const items: BNode[] = [];
      while (p < toks.length && !isP(peek(), ']')) {
        if (isP(peek(), ',')) { p++; continue; }
        const before = p;
        items.push(parseValue());
        if (p === before) p++;
      }
      p++;
      node = { kind: 'arr', items };
    } else if (t.t === 'id' && t.v === 'if' && isP(peek(1), '(')) {
      p++; skipGroup();
      return parseValue(nestedSink, parentType);
    } else if (isP(t, '(')) {
      skipGroup();
      return opaqueFrom(start);
    } else {
      p++;
      return opaqueFrom(start);
    }
    // anything after the first primary on the same expression makes it a computed value
    if (!endsHere()) return opaqueFrom(start);
    return node;
  };

  const parseResource = (parentType?: string): BicepResource | undefined => {
    p++; // resource
    const symbol = peek()!.v; p++;
    const typeTok = peek()!; p++;
    const raw = typeTok.v.replace(/@.*$/, '');
    const type = parentType && !raw.toLowerCase().startsWith('microsoft.') ? `${parentType}/${raw}` : raw;
    let existing = false;
    if (peek()?.t === 'id' && peek()!.v === 'existing') { existing = true; p++; }
    if (!isP(peek(), '=')) return undefined;
    p++;
    const nested: BicepResource[] = [];
    const body = parseValue(nested, type);
    return { symbol, type, existing, body, nested };
  };

  const flatten = (r: BicepResource): BicepResource[] => [r, ...r.nested.flatMap(flatten)];

  while (p < toks.length) {
    const t = toks[p]!;
    if (t.t === 'id' && KEYWORDS.has(t.v) && t.nl) {
      if (t.v === 'resource' && peek(1)?.t === 'id' && peek(2)?.t === 'str') {
        const r = parseResource();
        if (r) model.resources.push(...flatten(r));
        continue;
      }
      if ((t.v === 'param' || t.v === 'var') && peek(1)?.t === 'id') {
        const name = peek(1)!;
        p += 2;
        // optional type up to `=`; a statement without a default ends at the next line
        let depth = 0;
        while (p < toks.length) {
          const c = toks[p]!;
          if (depth === 0 && (isP(c, '=') || c.nl)) break;
          if (c.t === 'p' && OPEN.has(c.v)) depth++;
          else if (c.t === 'p' && CLOSE.has(c.v)) depth--;
          p++;
        }
        let value: BNode | undefined;
        if (isP(peek(), '=')) { p++; value = parseValue(); }
        if (t.v === 'param') model.params.set(name.v, { ...(value ? { value } : {}), range: range(name.start, name.end) });
        else if (value) model.vars.set(name.v, value);
        continue;
      }
      if (t.v === 'using' && peek(1)?.t === 'str') { model.using = peek(1)!.v; p += 2; continue; }
    }
    // everything else (modules, outputs, decorators, types, functions...) is skipped by token
    if (t.t === 'p' && OPEN.has(t.v)) skipGroup(); else p++;
  }
  return model;
}

/** Looks up a dotted path in an object node, descending through arrays; returns every node reached. */
export function lookup(node: BNode | undefined, path: string[]): BNode[] {
  if (!node) return [];
  if (path.length === 0) return [node];
  if (node.kind === 'arr') return node.items.flatMap((i) => lookup(i, path));
  if (node.kind !== 'obj') return [];
  return lookup(node.props.get(path[0]!), path.slice(1));
}
