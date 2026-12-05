const MARKER = /(?:#|\/\/|<!--|\/\*|;|--)\s*eol-ignore\b/;

/** The marker as the first non-whitespace content of a line, so the line is a pure comment. */
const LEADING_MARKER = new RegExp(`^\\s*${MARKER.source}`);

export const splitLines = (text: string): string[] => text.split(/\r?\n/);

/**
 * True when `line` (0-based) of `lines` carries an `eol-ignore` comment, or the line directly above is a pure
 * `eol-ignore` comment line. A trailing marker on the line above belongs to that line's own item and does not carry over.
 */
export function hasInlineIgnoreLines(lines: string[], line: number): boolean {
  if (MARKER.test(lines[line] ?? '')) return true;
  return line > 0 && LEADING_MARKER.test(lines[line - 1] ?? '');
}

export function hasInlineIgnore(text: string, line: number): boolean {
  return hasInlineIgnoreLines(splitLines(text), line);
}
