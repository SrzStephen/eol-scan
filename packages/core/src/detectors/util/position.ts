import type { Position, Range } from '../../types.js';

function positionAt(text: string, offset: number): Position {
  let line = 0;
  let lineStart = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++;
    lineStart = i + 1;
  }
  return { line, character: offset - lineStart };
}

/** LSP range for a [start, end) offset span. Offsets inside a line are unaffected by a preceding \r\n. */
export function rangeAt(text: string, startOffset: number, endOffset: number): Range {
  return { start: positionAt(text, startOffset), end: positionAt(text, endOffset) };
}

/** Range of the first occurrence of `needle` on 0-based `line`, searching from column `from`. */
export function findOnLine(text: string, line: number, needle: string, from = 0): Range | undefined {
  let start = 0;
  for (let i = 0; i < line; i++) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) return undefined;
    start = nl + 1;
  }
  let end = text.indexOf('\n', start);
  if (end === -1) end = text.length;
  if (end > start && text[end - 1] === '\r') end--;
  const idx = text.slice(start, end).indexOf(needle, from);
  if (idx === -1) return undefined;
  return rangeAt(text, start + idx, start + idx + needle.length);
}
