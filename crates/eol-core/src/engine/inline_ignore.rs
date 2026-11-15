//! Port of `engine/inline-ignore.ts`.

use crate::detectors::util::re;

/// `(?:#|\/\/|<!--|\/\*|;|--)\s*eol-ignore\b` with JS `\s` and an ASCII `\b`.
const MARKER: &str = r"(?:#|//|<!--|/\*|;|--)\s*eol-ignore(?-u:\b)";

/// True when `line` (0-based) carries an `eol-ignore` comment, or the line directly above is a pure
/// `eol-ignore` comment line. A trailing marker on the line above belongs to that line's own item
/// and does not carry over.
pub fn has_inline_ignore(text: &str, line: u32) -> bool {
    let marker = re!(MARKER);
    // The marker as the first non-whitespace content of a line, so the line is a pure comment.
    let leading = re!(&format!(r"^\s*{MARKER}"));
    // `text.split(/\r?\n/)`; a missing line reads as ''.
    let get = |n: usize| {
        text.split('\n')
            .nth(n)
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .unwrap_or("")
    };
    let line = line as usize;
    if marker.is_match(get(line)) {
        return true;
    }
    line > 0 && leading.is_match(get(line - 1))
}
