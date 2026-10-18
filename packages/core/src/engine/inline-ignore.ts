const MARKER = /(?:#|\/\/|<!--|\/\*|;|--)\s*eol-ignore\b/;

/** True when `line` (0-based) carries an `eol-ignore` comment, or the line directly above does. */
export function hasInlineIgnore(text: string, line: number): boolean {
  const lines = text.split(/\r?\n/);
  if (MARKER.test(lines[line] ?? '')) return true;
  return line > 0 && MARKER.test(lines[line - 1] ?? '');
}
