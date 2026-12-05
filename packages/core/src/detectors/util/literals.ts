import { parseTree, type Node } from 'jsonc-parser';

/** `python`: `#` comments, string prefixes, triple quotes. `c`: `//` and block comments, backticks (JS/TS, C#, Java, Kotlin, Go). */
export type Lang = 'python' | 'c';
/** A string literal's raw (still escaped) content, with offsets of the content inside the quotes. */
export interface Literal { value: string; start: number; end: number }

interface Lexed { literals: Literal[]; nonCode: [number, number][] }

function lex(text: string, lang: Lang): Lexed {
  const literals: Literal[] = [];
  const nonCode: [number, number][] = [];
  const n = text.length;
  let i = 0;
  const lineEnd = (from: number): number => { const e = text.indexOf('\n', from); return e === -1 ? n : e; };
  while (i < n) {
    const c = text[i]!;
    if ((lang === 'python' && c === '#') || (lang === 'c' && text.startsWith('//', i))) {
      const e = lineEnd(i);
      nonCode.push([i, e]);
      i = e;
      continue;
    }
    if (lang === 'c' && text.startsWith('/*', i)) {
      const e = text.indexOf('*/', i + 2);
      const stop = e === -1 ? n : e + 2;
      nonCode.push([i, stop]);
      i = stop;
      continue;
    }
    const triple = text.startsWith('"""', i) ? '"""' : lang === 'python' && text.startsWith("'''", i) ? "'''" : undefined;
    if (triple) {
      // Python docstrings / Java and Kotlin text blocks: skipped, never reported.
      let j = i + 3;
      while (j < n && !text.startsWith(triple, j)) j += text[j] === '\\' ? 2 : 1;
      const stop = Math.min(n, j + 3);
      nonCode.push([i, stop]);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || (c === '`' && lang === 'c')) {
      let j = i + 1;
      while (j < n && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      if (j >= n || text[j] !== c) {
        // Unterminated (an apostrophe in prose, say): it ends at the end of the line.
        const e = lineEnd(i);
        nonCode.push([i, e]);
        i = e;
        continue;
      }
      const value = text.slice(i + 1, j);
      nonCode.push([i, j + 1]);
      if (!interpolated(text, i, c, value, lang)) literals.push({ value, start: i + 1, end: j });
      i = j + 1;
      continue;
    }
    i++;
  }
  return { literals, nonCode };
}

/** Template strings whose text is built at run time: `${}` anywhere, Python f-strings and C# `$"..."` with `{`. */
function interpolated(text: string, quoteAt: number, quote: string, value: string, lang: Lang): boolean {
  if (value.includes('${')) return true;
  if (quote === '`' || !value.includes('{')) return false;
  const before = text.slice(Math.max(0, quoteAt - 3), quoteAt);
  if (lang === 'python') return /(?:^|[^\w])[rRbB]?[fF][rR]?$/.test(before);
  return before.endsWith('$') || before.endsWith('$@') || before.endsWith('@$');
}

/** String literals outside comments; backticks with `${` and Python triple-quoted strings are excluded. */
export function extractLiterals(text: string, lang: Lang): Literal[] {
  return lex(text, lang).literals;
}

/** `text` with comments and string literals blanked to spaces (newlines kept), so code patterns can be searched safely. */
export function maskNonCode(text: string, lang: Lang): string {
  const chars = text.split('');
  for (const [s, e] of lex(text, lang).nonCode) for (let k = s; k < e; k++) if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
  return chars.join('');
}

/** A notebook code cell's source and a map from offsets in it back to offsets in the notebook's JSON text. */
export interface CellSource { code: string; offset(i: number): number }

const ESC: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };

/** Decodes a JSON string node, recording the JSON offset each decoded character came from. */
function decode(json: string, node: Node, code: string[], pos: number[]): number {
  const end = node.offset + node.length - 1;
  let k = node.offset + 1;
  while (k < end) {
    pos.push(k);
    if (json[k] !== '\\') { code.push(json[k]!); k++; continue; }
    const e = json[k + 1]!;
    if (e === 'u') { code.push(String.fromCharCode(parseInt(json.slice(k + 2, k + 6), 16))); k += 6; } else { code.push(ESC[e] ?? e); k += 2; }
  }
  return end;
}

/** Code cells of an `.ipynb` notebook (source as a string or a list of lines). Invalid notebooks have none. */
export function notebookSource(json: string): CellSource[] {
  const root = parseTree(json);
  const cells = root?.type === 'object' ? root.children?.find((p) => p.children?.[0]?.value === 'cells')?.children?.[1] : undefined;
  if (!cells || cells.type !== 'array') return [];
  const out: CellSource[] = [];
  for (const cell of cells.children ?? []) {
    if (cell.type !== 'object') continue;
    const prop = (k: string): Node | undefined => cell.children?.find((p) => p.children?.[0]?.value === k)?.children?.[1];
    if (prop('cell_type')?.value !== 'code') continue;
    const src = prop('source');
    const parts = src?.type === 'string' ? [src] : src?.type === 'array' ? (src.children ?? []).filter((x) => x.type === 'string') : [];
    if (parts.length === 0) continue;
    const code: string[] = [];
    const pos: number[] = [];
    let last = 0;
    for (const p of parts) last = decode(json, p, code, pos);
    out.push({ code: code.join(''), offset: (i) => (i < pos.length ? pos[i]! : last) });
  }
  return out;
}
