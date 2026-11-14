//! LSP positions. Columns are UTF-16 code units (LSP default); inputs are byte offsets.

use crate::types::{Position, Range};

/// UTF-16 column of `byte_idx` within `line`. Clamps to the line length and rounds down
/// to a char boundary.
pub fn utf16_col(line: &str, byte_idx: usize) -> u32 {
    let mut end = byte_idx.min(line.len());
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    line[..end].chars().map(|c| c.len_utf16() as u32).sum()
}

/// Text of 0-based `line` without its terminator (`\n` or `\r\n`).
fn line_text(text: &str, line: u32) -> Option<&str> {
    let l = text.split('\n').nth(line as usize)?;
    Some(l.strip_suffix('\r').unwrap_or(l))
}

fn range_in_line(l: &str, line: u32, start_byte: usize, len: usize) -> Range {
    Range {
        start: Position {
            line,
            character: utf16_col(l, start_byte),
        },
        end: Position {
            line,
            character: utf16_col(l, start_byte.saturating_add(len)),
        },
    }
}

/// Range of `len` bytes starting at byte `start_byte` of 0-based `line` (offsets are within the line).
/// A missing line is treated as empty.
pub fn range_at(text: &str, line: u32, start_byte: usize, len: usize) -> Range {
    range_in_line(line_text(text, line).unwrap_or(""), line, start_byte, len)
}

/// Range of the first occurrence of `needle` on 0-based `line`.
pub fn find_on_line(text: &str, line: u32, needle: &str) -> Option<Range> {
    find_on_line_from(text, line, needle, 0)
}

/// Like [`find_on_line`], searching from byte offset `from` within the line (TS `findOnLine`'s
/// `from`, which is a UTF-16 index there). A `from` inside a multi-byte char rounds up to the
/// next char boundary; past the end of the line nothing is found.
pub fn find_on_line_from(text: &str, line: u32, needle: &str, from: usize) -> Option<Range> {
    let l = line_text(text, line)?;
    let mut from = from;
    while from < l.len() && !l.is_char_boundary(from) {
        from += 1;
    }
    let idx = from + l.get(from..)?.find(needle)?;
    Some(range_in_line(l, line, idx, needle.len()))
}
