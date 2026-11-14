//! Byte offset to LSP position conversion that stays linear on huge files.
//!
//! The TS `rangeAt` / `findOnLine` rescan the text from the start for every call, which is
//! quadratic over a large lockfile. [`LineIndex`] indexes the `\n` offsets once and remembers the
//! last UTF-16 column it computed, so ascending lookups on one (possibly 20 MB) line stay linear.
//! Lines split on `\n` only, exactly like TS `positionAt`; columns are UTF-16 code units.

use std::cell::Cell;

use crate::types::{Position, Range};

pub struct LineIndex<'a> {
    text: &'a str,
    /// Byte offset of the start of every `\n`-separated line.
    starts: Vec<usize>,
    /// (line, byte offset, UTF-16 column) of the last lookup.
    cursor: Cell<(usize, usize, u32)>,
}

/// UTF-16 length of `bytes` (valid UTF-8, possibly cut inside a char).
fn utf16_len(bytes: &[u8]) -> u32 {
    let mut n = 0u32;
    for &b in bytes {
        if b & 0xC0 != 0x80 {
            n += 1;
            if b >= 0xF0 {
                n += 1;
            }
        }
    }
    n
}

impl<'a> LineIndex<'a> {
    pub fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(
            text.bytes()
                .enumerate()
                .filter(|&(_, b)| b == b'\n')
                .map(|(i, _)| i + 1),
        );
        LineIndex {
            text,
            starts,
            cursor: Cell::new((0, 0, 0)),
        }
    }

    pub fn text(&self) -> &'a str {
        self.text
    }

    /// Number of `\n`-separated lines (TS `text.split('\n').length`).
    pub fn line_count(&self) -> usize {
        self.starts.len()
    }

    /// Byte offset where 0-based `line` starts.
    pub fn line_start(&self, line: usize) -> Option<usize> {
        self.starts.get(line).copied()
    }

    /// Text of `line` without its `\n` / `\r\n` terminator.
    pub fn line(&self, line: usize) -> Option<&'a str> {
        let start = *self.starts.get(line)?;
        let end = self
            .starts
            .get(line + 1)
            .map_or(self.text.len(), |&n| n - 1);
        let l = &self.text[start..end];
        Some(l.strip_suffix('\r').unwrap_or(l))
    }

    /// Position of byte `offset` (clamped to the text).
    pub fn pos(&self, offset: usize) -> Position {
        let offset = offset.min(self.text.len());
        let line = self.starts.partition_point(|&s| s <= offset) - 1;
        let (cl, co, cc) = self.cursor.get();
        let col = if cl == line && co <= offset {
            cc + utf16_len(&self.text.as_bytes()[co..offset])
        } else {
            utf16_len(&self.text.as_bytes()[self.starts[line]..offset])
        };
        self.cursor.set((line, offset, col));
        Position {
            line: line as u32,
            character: col,
        }
    }

    /// Range of the byte span `[start, end)`.
    pub fn range(&self, start: usize, end: usize) -> Range {
        let s = self.pos(start);
        Range {
            start: s,
            end: self.pos(end),
        }
    }

    /// Range of bytes `[a, b)` of `line`, offsets relative to the line start.
    pub fn line_range(&self, line: usize, a: usize, b: usize) -> Range {
        let base = self.starts.get(line).copied().unwrap_or(self.text.len());
        self.range(base + a, base + b)
    }

    /// TS `findOnLine(text, line, needle, from)`: range of the first `needle` on `line` at or
    /// after byte `from` of the line.
    pub fn find_on_line(&self, line: usize, needle: &str, from: usize) -> Option<Range> {
        let l = self.line(line)?;
        let mut from = from;
        while from < l.len() && !l.is_char_boundary(from) {
            from += 1;
        }
        let idx = from + l.get(from..)?.find(needle)?;
        Some(self.line_range(line, idx, idx + needle.len()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_are_utf16_and_split_on_lf_only() {
        let t = "a\r\né😀x\nlast";
        let ix = LineIndex::new(t);
        assert_eq!(ix.line_count(), 3);
        assert_eq!(ix.line(0), Some("a"));
        assert_eq!(ix.line(1), Some("é😀x"));
        let x = t.find('x').unwrap();
        assert_eq!(
            ix.pos(x),
            Position {
                line: 1,
                character: 3
            }
        );
        // out-of-order lookups recompute
        assert_eq!(ix.pos(0).character, 0);
        assert_eq!(ix.pos(t.len()).line, 2);
        assert_eq!(ix.pos(t.len() + 5).character, 4);
    }

    #[test]
    fn find_on_line_from_and_missing() {
        let ix = LineIndex::new("ab ab\nxx");
        let r = ix.find_on_line(0, "ab", 1).unwrap();
        assert_eq!((r.start.character, r.end.character), (3, 5));
        assert!(ix.find_on_line(0, "zz", 0).is_none());
        assert!(ix.find_on_line(9, "ab", 0).is_none());
    }
}
