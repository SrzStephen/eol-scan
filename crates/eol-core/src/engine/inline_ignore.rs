//! `eol-ignore` comments that silence a finding on their line or the line below.

use crate::detectors::util::re;

/// `(?:#|\/\/|<!--|\/\*|;|--)\s*eol-ignore\b` with JS `\s` and an ASCII `\b`.
const MARKER: &str = r"(?:#|//|<!--|/\*|;|--)\s*eol-ignore(?-u:\b)";

/// True when `line` (0-based) carries an `eol-ignore` comment, or the line directly above is a pure
/// `eol-ignore` comment line. A trailing marker on the line above belongs to that line's own item
/// and does not carry over.
pub fn has_inline_ignore(text: &str, line: u32) -> bool {
    let starts = line_starts(text);
    let line = line as usize;
    inline_ignored(
        line_at(text, &starts, line),
        line.checked_sub(1).map(|n| line_at(text, &starts, n)),
    )
}

/// [`has_inline_ignore`] given the item's line and the line above it (`None` on the first line).
pub(crate) fn inline_ignored(line: &str, above: Option<&str>) -> bool {
    let marker = re!(MARKER);
    // The marker as the first non-whitespace content of a line, so the line is a pure comment.
    let leading = re!(&format!(r"^\s*{MARKER}"));
    marker.is_match(line) || above.is_some_and(|a| leading.is_match(a))
}

/// The byte offset where each line of `text` starts (lines end at `\n`).
pub(crate) fn line_starts(text: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(text.match_indices('\n').map(|(i, _)| i + 1))
        .collect()
}

/// Line `n` (0-based) of `text` without its `\n` or `\r\n`; `""` past the end.
pub(crate) fn line_at<'a>(text: &'a str, starts: &[usize], n: usize) -> &'a str {
    let Some(&start) = starts.get(n) else {
        return "";
    };
    let end = starts.get(n + 1).map_or(text.len(), |&e| e - 1);
    let l = &text[start..end];
    l.strip_suffix('\r').unwrap_or(l)
}
