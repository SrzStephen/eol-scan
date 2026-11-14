//! THROWAWAY SPIKE (Task 2) - deleted in Task 14.
//!
//! Dumps every scalar's LSP range (0-based line, UTF-16 column) as computed from
//! yaml-rust2's marker API, in the same JSON shape as ts-dump.ts.
//!
//! yaml-rust2 0.13 only gives a *start* `Marker { index (chars), line (1-based), col (chars) }`
//! per event. There is no end marker, so the end (and the quote-excluded start) is recovered
//! from the source text by `scalar_span` below: the "smallest workaround".
use std::collections::BTreeMap;

use serde_json::{json, Value};
use yaml_rust2::parser::{Event, MarkedEventReceiver, Parser};
use yaml_rust2::scanner::{Marker, TScalarStyle};

#[derive(Default)]
struct Collect {
    scalars: Vec<(String, TScalarStyle, Marker)>,
}

impl MarkedEventReceiver for Collect {
    fn on_event(&mut self, ev: Event, mark: Marker) {
        if let Event::Scalar(v, style, _anchor, _tag) = ev {
            self.scalars.push((v, style, mark));
        }
    }
}

/// Char-index -> UTF-16 offset table plus TS-compatible `positionAt`.
struct Src {
    chars: Vec<char>,
    u16: Vec<usize>,
    nl_u16: Vec<usize>, // UTF-16 offsets of every '\n'
}

impl Src {
    fn new(text: &str) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let mut u16 = Vec::with_capacity(chars.len() + 1);
        let mut nl_u16 = Vec::new();
        let mut off = 0;
        for &c in &chars {
            u16.push(off);
            if c == '\n' {
                nl_u16.push(off);
            }
            off += c.len_utf16();
        }
        u16.push(off);
        Src { chars, u16, nl_u16 }
    }

    /// Same algorithm as packages/core/src/detectors/util/position.ts `positionAt`.
    fn pos(&self, char_idx: usize) -> (usize, usize) {
        let off = self.u16[char_idx];
        let line = self.nl_u16.partition_point(|&n| n < off);
        let line_start = if line == 0 { 0 } else { self.nl_u16[line - 1] + 1 };
        (line, off - line_start)
    }

    fn at(&self, i: usize) -> Option<char> {
        self.chars.get(i).copied()
    }
}

fn is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

/// [start, end) char span matching the TS `scalarRange` (quotes excluded), from the start
/// marker plus a re-scan of the source. Implicit empty scalars come out at the next token.
fn scalar_span(src: &Src, value: &str, style: TScalarStyle, start: usize) -> (usize, usize) {
    match style {
        TScalarStyle::DoubleQuoted => {
            let mut i = start + 1;
            while let Some(c) = src.at(i) {
                match c {
                    '\\' => i += 2,
                    '"' => break,
                    _ => i += 1,
                }
            }
            (start + 1, i)
        }
        TScalarStyle::SingleQuoted => {
            let mut i = start + 1;
            while let Some(c) = src.at(i) {
                if c == '\'' {
                    if src.at(i + 1) == Some('\'') {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            (start + 1, i)
        }
        TScalarStyle::Literal | TScalarStyle::Folded => {
            // yaml-rust2 puts the block scalar marker on the first *content* character, but TS
            // starts the range at the `|`/`>` header. Walk back to the header line.
            // TS end: keep (`+`) -> start of the first following non-blank line indented less
            // than the content (or EOF), i.e. trailing blank lines included; clip/strip -> just
            // after the last content line's line break.
            let start = block_header(src, start);
            let mut i = start + 1;
            let mut keep = false;
            while src.at(i).is_some_and(|c| c.is_ascii_digit() || c == '+' || c == '-') {
                keep |= src.at(i) == Some('+');
                i += 1;
            }
            while src.at(i).is_some_and(|c| c != '\n') {
                i += 1;
            }
            if src.at(i).is_none() {
                return (start, i);
            }
            i += 1; // first content line
            let mut last_content_end = i;
            let mut content_indent: Option<usize> = None;
            let stop = loop {
                let line_start = i;
                let mut ind = 0;
                while src.at(i) == Some(' ') {
                    i += 1;
                    ind += 1;
                }
                let mut content = false;
                match src.at(i) {
                    None => break i,
                    Some('\n') | Some('\r') => {}
                    Some(_) => {
                        let ci = *content_indent.get_or_insert(ind);
                        if ind < ci {
                            break line_start;
                        }
                        content = true;
                    }
                }
                while src.at(i).is_some_and(|c| c != '\n') {
                    i += 1;
                }
                if src.at(i).is_some() {
                    i += 1;
                }
                if content {
                    last_content_end = i;
                }
                if src.at(i).is_none() {
                    break i;
                }
            };
            (start, if keep { stop } else { last_content_end })
        }
        TScalarStyle::Plain => {
            // Plain: no escapes, so the source matches the value except where line folding
            // turned (whitespace + line breaks + indentation) into ' ' or '\n'.
            let v: Vec<char> = value.chars().collect();
            let (mut i, mut j) = (start, 0);
            while j < v.len() {
                match src.at(i) {
                    Some(c) if c == v[j] => {
                        i += 1;
                        j += 1;
                    }
                    Some(c) if is_ws(c) => {
                        while src.at(i).is_some_and(is_ws) {
                            i += 1;
                        }
                        while j < v.len() && (v[j] == ' ' || v[j] == '\n') {
                            j += 1;
                        }
                    }
                    _ => break, // mismatch: give up (reported by the diff)
                }
            }
            (start, i)
        }
    }
}

/// Index of the `|`/`>` indicator for a block scalar whose content marker is at `mark`:
/// the nearest preceding non-blank line, last indicator followed only by [0-9+-] then
/// whitespace / comment / EOL.
fn block_header(src: &Src, mark: usize) -> usize {
    let line_start = |mut i: usize| {
        while i > 0 && src.at(i - 1) != Some('\n') {
            i -= 1;
        }
        i
    };
    let mut ls = line_start(mark);
    loop {
        if ls == 0 {
            return mark; // no header line found; give up
        }
        let prev = line_start(ls - 1);
        let blank = (prev..ls - 1).all(|k| matches!(src.at(k), Some(' ' | '\t' | '\r')));
        ls = prev;
        if !blank {
            break;
        }
    }
    let mut found = None;
    let mut k = ls;
    while let Some(c) = src.at(k) {
        if c == '\n' {
            break;
        }
        if c == '#' && k > ls && matches!(src.at(k - 1), Some(' ' | '\t')) {
            break; // comment
        }
        if c == '|' || c == '>' {
            let mut j = k + 1;
            while src.at(j).is_some_and(|d| d.is_ascii_digit() || d == '+' || d == '-') {
                j += 1;
            }
            if src.at(j).is_none_or(is_ws) {
                found = Some(k);
            }
        }
        k += 1;
    }
    found.unwrap_or(mark)
}

fn style_name(s: TScalarStyle) -> &'static str {
    match s {
        TScalarStyle::Plain => "PLAIN",
        TScalarStyle::SingleQuoted => "QUOTE_SINGLE",
        TScalarStyle::DoubleQuoted => "QUOTE_DOUBLE",
        TScalarStyle::Literal => "BLOCK_LITERAL",
        TScalarStyle::Folded => "BLOCK_FOLDED",
    }
}

fn main() {
    let mut out = BTreeMap::new();
    for file in std::env::args().skip(1) {
        let text = std::fs::read_to_string(&file).expect("read");
        let mut c = Collect::default();
        let res = Parser::new_from_str(&text).load(&mut c, true);
        let v: Value = match res {
            Err(e) => json!({ "error": e.to_string() }),
            Ok(()) => {
                let src = Src::new(&text);
                let scalars: Vec<Value> = c
                    .scalars
                    .iter()
                    .map(|(val, style, m)| {
                        let (s, e) = scalar_span(&src, val, *style, m.index());
                        json!({
                            "style": style_name(*style),
                            "value": val,
                            "s": src.pos(s),
                            "e": src.pos(e),
                            // raw marker, 0-based line, col as yaml-rust2 reports it (chars)
                            "mark": [m.line() - 1, m.col()],
                            "markIndex": m.index(),
                        })
                    })
                    .collect();
                json!({ "scalars": scalars })
            }
        };
        out.insert(file, v);
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
