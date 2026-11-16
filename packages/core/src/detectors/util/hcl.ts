/**
 * A small HCL (and Terraform JSON) reader: blocks, attributes and the handful of expression forms
 * a version can be written as. Anything it does not understand (function calls, conditionals,
 * for-expressions, splats) becomes `kind: 'other'` and is never evaluated.
 */
import type { Range } from '../../types.js';
import { rangeAt } from './position.js';

export type TemplatePart = { lit: string } | { ref: string } | { other: string };
export interface HclExpr {
  kind: 'string' | 'template' | 'number' | 'bool' | 'ref' | 'tuple' | 'object' | 'other';
  value?: string | boolean; ref?: string; parts?: TemplatePart[];
  items?: HclExpr[]; entries?: Map<string, HclExpr>;
  range: Range; text: string;
}
export interface HclBody { attrs: Map<string, HclExpr>; blocks: HclBlock[] }
export interface HclBlock { type: string; labels: string[]; body: HclBody; range: Range }

const REF = /^(?:var|local|module|data)(?:\.[A-Za-z_][\w-]*)+$/;

// ---------------------------------------------------------------------------------------------
// Tokenizer

type TokType = 'ident' | 'string' | 'heredoc' | 'number' | 'punct' | 'nl' | 'eof';
interface Tok { t: TokType; v: string; s: number; e: number; parts?: TemplatePart[]; directive?: boolean; cs?: number; ce?: number }

const MULTI = ['==', '!=', '<=', '>=', '=>', '&&', '||', '...'];

/** Splits string/heredoc content into literal and `${}` parts. `$${` and `%%{` are escapes. */
function templateParts(src: string, start: number, end: number, escapes: boolean): { parts: TemplatePart[]; directive: boolean } {
  const parts: TemplatePart[] = [];
  let lit = '';
  let directive = false;
  let i = start;
  while (i < end) {
    const c = src[i]!;
    if (escapes && c === '\\' && i + 1 < end) {
      const n = src[i + 1]!;
      lit += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
      i += 2;
      continue;
    }
    if ((c === '$' || c === '%') && src[i + 1] === c && src[i + 2] === '{') { lit += `${c}{`; i += 3; continue; }
    if ((c === '$' || c === '%') && src[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      let inStr = false;
      for (; j < end && depth > 0; j++) {
        const d = src[j]!;
        if (inStr) { if (d === '\\') j++; else if (d === '"') inStr = false; continue; }
        if (d === '"') inStr = true;
        else if (d === '{') depth++;
        else if (d === '}') depth--;
      }
      const inner = src.slice(i + 2, j - 1).trim().replace(/^~/, '').replace(/~$/, '').trim();
      if (lit) { parts.push({ lit }); lit = ''; }
      if (c === '%') directive = true;
      parts.push(REF.test(inner) ? { ref: inner } : { other: inner });
      i = j;
      continue;
    }
    lit += c;
    i++;
  }
  if (lit || parts.length === 0) parts.push({ lit });
  return { parts, directive };
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (c === '\n') { out.push({ t: 'nl', v: '\n', s: i, e: i + 1 }); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '#' || (c === '/' && src[i + 1] === '/')) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const j = src.indexOf('*/', i + 2); i = j === -1 ? n : j + 2; continue; }
    if (c === '"') {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        const d = src[j]!;
        if (d === '\\') { j += 2; continue; }
        if ((d === '$' || d === '%') && src[j + 1] === '{') { depth++; j += 2; continue; }
        if (depth > 0 && d === '{') { depth++; j++; continue; }
        if (depth > 0 && d === '}') { depth--; j++; continue; }
        if (depth > 0 && d === '"') {
          // A quoted string inside an interpolation.
          j++;
          while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
          j++;
          continue;
        }
        if (depth === 0 && (d === '"' || d === '\n')) break;
        j++;
      }
      const { parts, directive } = templateParts(src, i + 1, j, true);
      out.push({ t: 'string', v: src.slice(i + 1, j), s: i, e: Math.min(j + 1, n), parts, directive, cs: i + 1, ce: j });
      i = j + 1;
      continue;
    }
    if (c === '<' && src[i + 1] === '<') {
      const m = /^<<(-?)([A-Za-z_]\w*)[ \t]*\r?\n/.exec(src.slice(i, i + 200));
      if (m) {
        const bodyStart = i + m[0].length;
        const endRe = new RegExp(`^[ \\t]*${m[2]}[ \\t]*\\r?$`, 'm');
        const rest = src.slice(bodyStart);
        const em = endRe.exec(rest);
        const bodyEnd = em ? bodyStart + em.index : n;
        const after = em ? bodyStart + em.index + em[0].length : n;
        const { parts, directive } = templateParts(src, bodyStart, bodyEnd, false);
        out.push({ t: 'heredoc', v: src.slice(bodyStart, bodyEnd), s: i, e: after, parts, directive, cs: bodyStart, ce: bodyEnd });
        i = after;
        continue;
      }
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < n && /[0-9.eE]/.test(src[j]!)) j++;
      out.push({ t: 'number', v: src.slice(i, j), s: i, e: j });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[\w-]/.test(src[j]!)) j++;
      out.push({ t: 'ident', v: src.slice(i, j), s: i, e: j });
      i = j;
      continue;
    }
    const multi = MULTI.find((m) => src.startsWith(m, i));
    if (multi) { out.push({ t: 'punct', v: multi, s: i, e: i + multi.length }); i += multi.length; continue; }
    out.push({ t: 'punct', v: c, s: i, e: i + 1 });
    i++;
  }
  out.push({ t: 'eof', v: '', s: n, e: n });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Parser

class Parser {
  private i = 0;
  constructor(private readonly src: string, private readonly toks: Tok[]) {}

  private peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]!; }
  private next(): Tok { return this.toks[Math.min(this.i++, this.toks.length - 1)]!; }
  private skipNl(): void { while (this.peek().t === 'nl') this.i++; }
  private isP(t: Tok, v: string): boolean { return t.t === 'punct' && t.v === v; }
  private range(s: number, e: number): Range { return rangeAt(this.src, s, e); }

  body(inBlock: boolean): HclBody {
    const attrs = new Map<string, HclExpr>();
    const blocks: HclBlock[] = [];
    for (;;) {
      this.skipNl();
      const t = this.peek();
      if (t.t === 'eof') return { attrs, blocks };
      if (inBlock && this.isP(t, '}')) { this.i++; return { attrs, blocks }; }
      if (t.t !== 'ident') { this.skipLine(); continue; }
      const after = this.peek(1);
      if (this.isP(after, '=')) {
        this.i += 2;
        attrs.set(t.v, this.expr());
        continue;
      }
      const labels: string[] = [];
      let j = 1;
      while (this.peek(j).t === 'string' || this.peek(j).t === 'ident') { labels.push(this.peek(j).t === 'string' ? (this.peek(j).parts?.map((p) => ('lit' in p ? p.lit : '')).join('') ?? '') : this.peek(j).v); j++; }
      if (!this.isP(this.peek(j), '{')) { this.skipLine(); continue; }
      this.i += j + 1;
      const body = this.body(true);
      blocks.push({ type: t.v, labels, body, range: this.range(t.s, this.toks[this.i - 1]!.e) });
    }
  }

  private skipLine(): void {
    let depth = 0;
    for (;;) {
      const t = this.peek();
      if (t.t === 'eof') return;
      if (depth === 0 && t.t === 'nl') { this.i++; return; }
      if (depth === 0 && this.isP(t, '}')) return;
      if (t.t === 'punct' && '([{'.includes(t.v)) depth++;
      if (t.t === 'punct' && ')]}'.includes(t.v)) depth--;
      this.i++;
    }
  }

  private terminator(t: Tok): boolean {
    return t.t === 'nl' || t.t === 'eof' || (t.t === 'punct' && [',', ']', '}', ')'].includes(t.v));
  }

  expr(): HclExpr {
    const start = this.peek();
    let e = this.primary();
    if (!this.terminator(this.peek())) {
      // Operators, calls, indexes, conditionals: consume the rest of the expression.
      let depth = 0;
      for (;;) {
        const t = this.peek();
        if (t.t === 'eof') break;
        if (depth === 0 && this.terminator(t)) break;
        if (t.t === 'nl' && depth === 0) break;
        if (t.t === 'punct' && '([{'.includes(t.v)) depth++;
        if (t.t === 'punct' && ')]}'.includes(t.v)) depth--;
        this.i++;
      }
      const end = this.toks[this.i - 1]!.e;
      e = { kind: 'other', range: this.range(start.s, end), text: this.src.slice(start.s, end) };
    }
    return e;
  }

  private stringExpr(t: Tok): HclExpr {
    const range = this.range(t.cs!, t.ce!);
    const text = this.src.slice(t.cs!, t.ce!);
    const parts = t.parts ?? [];
    if (t.directive || parts.some((p) => 'other' in p)) return { kind: 'other', range, text };
    if (parts.every((p) => 'lit' in p)) return { kind: 'string', value: parts.map((p) => (p as { lit: string }).lit).join(''), range, text };
    return { kind: 'template', parts, range, text };
  }

  private primary(): HclExpr {
    const t = this.next();
    if (t.t === 'string' || t.t === 'heredoc') return this.stringExpr(t);
    if (t.t === 'number') return { kind: 'number', value: t.v, range: this.range(t.s, t.e), text: t.v };
    if (t.t === 'ident') {
      if (t.v === 'true' || t.v === 'false') return { kind: 'bool', value: t.v === 'true', range: this.range(t.s, t.e), text: t.v };
      let path = t.v;
      let end = t.e;
      while (this.isP(this.peek(), '.') && this.peek(1).t === 'ident') { path += `.${this.peek(1).v}`; end = this.peek(1).e; this.i += 2; }
      const range = this.range(t.s, end);
      return REF.test(path) ? { kind: 'ref', ref: path, range, text: path } : { kind: 'other', range, text: path };
    }
    if (this.isP(t, '[')) {
      const items: HclExpr[] = [];
      for (;;) {
        this.skipNl();
        if (this.isP(this.peek(), ']')) { this.i++; break; }
        if (this.peek().t === 'eof') break;
        items.push(this.expr());
        this.skipNl();
        if (this.isP(this.peek(), ',')) this.i++;
        else if (!this.isP(this.peek(), ']')) { this.skipToClose(']'); break; }
      }
      const end = this.toks[this.i - 1]!.e;
      return { kind: 'tuple', items, range: this.range(t.s, end), text: this.src.slice(t.s, end) };
    }
    if (this.isP(t, '{')) {
      const entries = new Map<string, HclExpr>();
      for (;;) {
        this.skipNl();
        const k = this.peek();
        if (this.isP(k, '}')) { this.i++; break; }
        if (k.t === 'eof') break;
        const sep = this.peek(1);
        if ((k.t === 'ident' || k.t === 'string') && (this.isP(sep, '=') || this.isP(sep, ':'))) {
          this.i += 2;
          const key = k.t === 'string' ? (k.parts?.map((p) => ('lit' in p ? p.lit : '')).join('') ?? k.v) : k.v;
          entries.set(key, this.expr());
        } else {
          this.skipToClose('}');
          break;
        }
        this.skipNl();
        if (this.isP(this.peek(), ',')) this.i++;
      }
      const end = this.toks[this.i - 1]!.e;
      return { kind: 'object', entries, range: this.range(t.s, end), text: this.src.slice(t.s, end) };
    }
    if (t.t === 'punct' && '(['.includes(t.v)) this.skipToClose(t.v === '(' ? ')' : ']');
    const end = this.toks[this.i - 1]!.e;
    return { kind: 'other', range: this.range(t.s, end), text: this.src.slice(t.s, end) };
  }

  private skipToClose(close: string): void {
    let depth = 1;
    const open = close === ')' ? '(' : close === ']' ? '[' : '{';
    while (this.peek().t !== 'eof') {
      const t = this.next();
      if (this.isP(t, open)) depth++;
      else if (this.isP(t, close) && --depth === 0) return;
    }
  }
}

export function parseHcl(src: string): HclBody {
  return new Parser(src, tokenize(src)).body(false);
}

// ---------------------------------------------------------------------------------------------
// Terraform JSON syntax (*.tf.json)

interface JVal { k: 'obj' | 'arr' | 'str' | 'num' | 'bool' | 'null'; v?: string | boolean; entries?: [string, JVal][]; items?: JVal[]; s: number; e: number }

function parseJsonPos(src: string): JVal {
  let i = 0;
  const ws = (): void => { while (i < src.length && /\s/.test(src[i]!)) i++; };
  const str = (): JVal => {
    const s = i;
    i++;
    let v = '';
    while (i < src.length && src[i] !== '"') {
      if (src[i] === '\\') {
        const n = src[i + 1]!;
        if (n === 'u') { v += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)); i += 6; continue; }
        v += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === 'b' ? '\b' : n === 'f' ? '\f' : n;
        i += 2;
        continue;
      }
      v += src[i++];
    }
    i++;
    return { k: 'str', v, s, e: i };
  };
  const val = (): JVal => {
    ws();
    const s = i;
    const c = src[i];
    if (c === '{') {
      i++;
      const entries: [string, JVal][] = [];
      ws();
      if (src[i] === '}') { i++; return { k: 'obj', entries, s, e: i }; }
      for (;;) {
        ws();
        const key = str();
        ws(); i++; // ':'
        entries.push([key.v as string, val()]);
        ws();
        if (src[i] === ',') { i++; continue; }
        i++;
        return { k: 'obj', entries, s, e: i };
      }
    }
    if (c === '[') {
      i++;
      const items: JVal[] = [];
      ws();
      if (src[i] === ']') { i++; return { k: 'arr', items, s, e: i }; }
      for (;;) {
        items.push(val());
        ws();
        if (src[i] === ',') { i++; continue; }
        i++;
        return { k: 'arr', items, s, e: i };
      }
    }
    if (c === '"') return str();
    const m = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 40));
    if (!m) throw new SyntaxError(`Unexpected token at ${i}`);
    i += m[1]!.length;
    if (m[1] === 'true' || m[1] === 'false') return { k: 'bool', v: m[1] === 'true', s, e: i };
    if (m[1] === 'null') return { k: 'null', s, e: i };
    return { k: 'num', v: m[1], s, e: i };
  };
  return val();
}

const LABELS: Record<string, number> = { resource: 2, data: 2, module: 1, variable: 1, output: 1, provider: 1, locals: 0, terraform: 0 };
const ATTRS_ONLY = new Set(['module', 'variable', 'locals', 'output']);

function jsonExpr(src: string, v: JVal): HclExpr {
  const range = rangeAt(src, v.s, v.e);
  const text = src.slice(v.s, v.e);
  if (v.k === 'str') {
    const s = v.v as string;
    const cr = rangeAt(src, v.s + 1, v.e - 1);
    const { parts, directive } = templateParts(s, 0, s.length, false);
    if (directive || parts.some((p) => 'other' in p)) return { kind: 'other', range: cr, text: s };
    if (parts.every((p) => 'lit' in p)) return { kind: 'string', value: s, range: cr, text: s };
    return { kind: 'template', parts, range: cr, text: s };
  }
  if (v.k === 'num') return { kind: 'number', value: v.v as string, range, text };
  if (v.k === 'bool') return { kind: 'bool', value: v.v as boolean, range, text };
  if (v.k === 'arr') return { kind: 'tuple', items: v.items!.map((x) => jsonExpr(src, x)), range, text };
  if (v.k === 'obj') return { kind: 'object', entries: new Map(v.entries!.map(([k, x]) => [k, jsonExpr(src, x)])), range, text };
  return { kind: 'other', range, text };
}

function jsonBody(src: string, obj: JVal, attrsOnly: boolean): HclBody {
  const attrs = new Map<string, HclExpr>();
  const blocks: HclBlock[] = [];
  for (const [k, v] of obj.entries ?? []) {
    const objs = v.k === 'obj' ? [v] : v.k === 'arr' && v.items!.length > 0 && v.items!.every((x) => x.k === 'obj') ? v.items! : undefined;
    if (!attrsOnly && objs) {
      for (const o of objs) blocks.push({ type: k, labels: [], body: jsonBody(src, o, false), range: rangeAt(src, o.s, o.e) });
    } else {
      attrs.set(k, jsonExpr(src, v));
    }
  }
  return { attrs, blocks };
}

/** Top-level entries of a JSON object as expressions (`*.tfvars.json`). */
export function parseJsonAttrs(src: string): Map<string, HclExpr> {
  const root = parseJsonPos(src);
  return new Map(root.k === 'obj' ? root.entries!.map(([k, v]) => [k, jsonExpr(src, v)]) : []);
}

export function parseHclJson(src: string): HclBody {
  const root = parseJsonPos(src);
  const blocks: HclBlock[] = [];
  if (root.k !== 'obj') return { attrs: new Map(), blocks };
  const visit = (type: string, v: JVal, labels: string[], depth: number): void => {
    const want = LABELS[type]!;
    const objs = v.k === 'arr' ? v.items!.filter((x) => x.k === 'obj') : v.k === 'obj' ? [v] : [];
    for (const o of objs) {
      if (labels.length === want) {
        blocks.push({ type, labels, body: jsonBody(src, o, ATTRS_ONLY.has(type)), range: rangeAt(src, o.s, o.e) });
      } else {
        for (const [k, x] of o.entries ?? []) visit(type, x, [...labels, k], depth + 1);
      }
    }
  };
  for (const [k, v] of root.entries!) if (k in LABELS) visit(k, v, [], 0);
  return { attrs: new Map(), blocks };
}
