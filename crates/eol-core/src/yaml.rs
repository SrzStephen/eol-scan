//! YAML with source positions: a port of `packages/core/src/detectors/util/yaml.ts`.
//!
//! [`parse_yaml`] parses a (possibly multi-document) YAML stream into a small tree of
//! [`YamlNode`]s. Every scalar written in the source carries its LSP [`Range`] (0-based lines,
//! UTF-16 columns), computed exactly like the TS `scalarRange`:
//!
//! * quoted scalars exclude their quotes;
//! * plain scalars end after their last character (trailing spaces and comments excluded);
//! * block scalars (`|`, `>`) start at the indicator and end after the last content line's
//!   line break (keep chomping `+` also includes trailing blank lines);
//! * offsets are counted over the whole text, a `\r` before `\n` is an ordinary unit.
//!
//! yaml-rust2 only reports a scalar's start (a char index), so the end and the quote/indicator
//! adjustments are recovered by re-reading the source ([`scalar_span`]).
//!
//! Deliberate behaviour, chosen for parity with the TS `yaml` library (v2, YAML 1.2 core schema):
//!
//! * A leading UTF-8 BOM is skipped but still counts as one UTF-16 unit in positions.
//! * Duplicate mapping keys (equal resolved scalar values, e.g. `1` and `1.0`, or two `<<`)
//!   are an error, as TS reports "Map keys must be unique".
//! * Unknown aliases (`*nope`, or an anchor from an earlier document) are accepted as
//!   [`NodeKind::Alias`] nodes, as TS accepts them. yaml-rust2 rejects them, so the `*` is
//!   replaced by a placeholder letter and the resulting scalar turned back into an alias. All
//!   unknown aliases are found in one token pre-pass and patched at once (linear time); a
//!   bounded fallback ([`MAX_ALIAS_RETRIES`] re-parses, then an "alias limit exceeded" error)
//!   covers any the pre-pass could miss.
//! * Aliases are never resolved: like TS `walkPairs`, consumers see an [`NodeKind::Alias`].
//! * An implicit empty scalar (`key:` with no value) has no range (TS gives a zero-width one;
//!   no detector reads null values).
//! * Known divergence: a lone `\r` line break is accepted here and rejected by TS.
//! * Nesting deeper than [`MAX_DEPTH`] collections is a "recursion limit exceeded" error (TS
//!   recurses until the JS stack overflows and the scan reports that `RangeError`). The parser
//!   is driven event by event (yaml-rust2's `load` recurses per level), and the tree is never
//!   deeper than the cap, so a hostile file cannot overflow the small WASM stack.

use std::collections::HashSet;
use std::fmt;

use yaml_rust2::parser::{Event, MarkedEventReceiver, Parser, Tag};
use yaml_rust2::scanner::{Marker, ScanError, TScalarStyle};

use crate::types::{Position, Range};

/// One step of a key path: a mapping key (as JS `String(key)` would print it) or a sequence index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathSeg {
    Key(String),
    Index(usize),
}

/// A key path from a document root, as passed to [`YamlDoc::walk`].
pub type Path = [PathSeg];

/// How a scalar was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScalarStyle {
    Plain,
    SingleQuoted,
    DoubleQuoted,
    /// `|`
    Literal,
    /// `>`
    Folded,
}

/// The type a scalar resolves to under the YAML 1.2 core schema (what `typeof node.value` is in TS).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScalarKind {
    Null,
    Bool(bool),
    Int,
    Float,
    Str,
}

/// A scalar value.
#[derive(Debug, Clone, PartialEq)]
pub struct Scalar {
    /// Decoded value (escapes processed, lines folded). For numbers this is the source spelling.
    pub value: String,
    pub style: ScalarStyle,
    /// Resolved type, taking an explicit tag into account.
    pub kind: ScalarKind,
    /// Source range (quotes excluded). `None` only for an implicit empty scalar.
    pub range: Option<Range>,
}

/// Node payload.
#[derive(Debug, Clone, PartialEq)]
pub enum NodeKind {
    Scalar(Scalar),
    /// Mapping entries in source order.
    Map(Vec<(YamlNode, YamlNode)>),
    Seq(Vec<YamlNode>),
    /// An alias (`*name`). Never resolved, exactly like the TS util.
    Alias,
}

/// A YAML node: an optional explicit tag plus its payload.
#[derive(Debug, Clone, PartialEq)]
pub struct YamlNode {
    /// Explicit tag as TS reports it: `!Ref`, `!`, or `tag:yaml.org,2002:str` for `!!str`.
    pub tag: Option<String>,
    pub kind: NodeKind,
}

/// A parsed YAML stream: one root node per document.
#[derive(Debug, Clone, PartialEq)]
pub struct YamlDoc {
    pub documents: Vec<YamlNode>,
}

/// A syntax error (or a duplicate key). The message is yaml-rust2's, not the TS one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YamlError {
    pub message: String,
    pub position: Option<Position>,
}

impl fmt::Display for YamlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.position {
            Some(p) => write!(
                f,
                "{} at line {} column {}",
                self.message,
                p.line + 1,
                p.character + 1
            ),
            None => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for YamlError {}

impl YamlDoc {
    /// Calls `f` for every mapping value and sequence item of every document, with its key path
    /// (the path restarts at each document). Port of TS `walkPairs`: a node is visited before
    /// its children; keys themselves are not visited.
    pub fn walk(&self, f: &mut impl FnMut(&Path, &YamlNode)) {
        for d in &self.documents {
            d.walk(f);
        }
    }
}

impl YamlNode {
    /// [`YamlDoc::walk`] from this node (its own path is empty and it is not visited itself).
    pub fn walk(&self, f: &mut impl FnMut(&Path, &YamlNode)) {
        walk_rec(self, &mut Vec::new(), f);
    }

    pub fn as_scalar(&self) -> Option<&Scalar> {
        match &self.kind {
            NodeKind::Scalar(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_map(&self) -> Option<&[(YamlNode, YamlNode)]> {
        match &self.kind {
            NodeKind::Map(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_seq(&self) -> Option<&[YamlNode]> {
        match &self.kind {
            NodeKind::Seq(s) => Some(s),
            _ => None,
        }
    }

    pub fn is_alias(&self) -> bool {
        matches!(self.kind, NodeKind::Alias)
    }

    /// Value of the first entry whose key is a string scalar equal to `key` (TS `map.get(key, true)`:
    /// a key that resolves to a number or bool never matches). `None` when this is not a mapping.
    pub fn get(&self, key: &str) -> Option<&YamlNode> {
        self.as_map()?
            .iter()
            .find(|(k, _)| {
                k.as_scalar()
                    .is_some_and(|s| s.kind == ScalarKind::Str && s.value == key)
            })
            .map(|(_, v)| v)
    }

    /// Whether this mapping has the string key `key`.
    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// Range of a scalar node (`None` for collections, aliases and implicit empty scalars).
    pub fn range(&self) -> Option<Range> {
        self.as_scalar()?.range
    }

    /// Scalar text as the TS detectors read it (`text()` in yaml-images.ts): `None` for null and
    /// non-scalars, `"true"`/`"false"` for booleans, the source spelling for numbers (`3.10`),
    /// the decoded value for strings.
    pub fn text(&self) -> Option<&str> {
        let s = self.as_scalar()?;
        match s.kind {
            ScalarKind::Null => None,
            ScalarKind::Bool(true) => Some("true"),
            ScalarKind::Bool(false) => Some("false"),
            ScalarKind::Int | ScalarKind::Float | ScalarKind::Str => Some(&s.value),
        }
    }
}

fn walk_rec(node: &YamlNode, path: &mut Vec<PathSeg>, f: &mut impl FnMut(&Path, &YamlNode)) {
    match &node.kind {
        NodeKind::Map(pairs) => {
            for (k, v) in pairs {
                path.push(PathSeg::Key(key_string(k)));
                f(path, v);
                walk_rec(v, path, f);
                path.pop();
            }
        }
        NodeKind::Seq(items) => {
            for (i, v) in items.iter().enumerate() {
                path.push(PathSeg::Index(i));
                f(path, v);
                walk_rec(v, path, f);
                path.pop();
            }
        }
        NodeKind::Scalar(_) | NodeKind::Alias => {}
    }
}

/// JS `String(key.value)` for scalar keys. Non-scalar keys (rare) become an empty string.
pub(crate) fn key_string(k: &YamlNode) -> String {
    let Some(s) = k.as_scalar() else {
        return String::new();
    };
    match s.kind {
        ScalarKind::Null => "null".into(),
        ScalarKind::Bool(b) => b.to_string(),
        ScalarKind::Int | ScalarKind::Float => match number_value(&s.value) {
            Some(n) => js_number(n),
            None => s.value.clone(),
        },
        ScalarKind::Str => s.value.clone(),
    }
}

/// Approximation of JS `String(number)` (exact for integers below 1e21 and plain decimals).
fn js_number(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{n:.0}")
    } else {
        n.to_string()
    }
}

/// Parses a YAML stream (all documents). Errors on the first syntax error or duplicate key,
/// as the TS `parseYamlDoc` throws.
pub fn parse_yaml(text: &str) -> Result<YamlDoc, YamlError> {
    let (body, offset) = match text.strip_prefix('\u{feff}') {
        Some(b) => (b, 1),
        None => (text, 0),
    };
    let src = Src::new(text);
    // Char indices (in `body`) of unknown aliases rewritten to placeholder scalars. Found in one
    // token pre-pass and patched together, so the stream is normally parsed once (re-parsing per
    // alias was quadratic: thousands of unknown aliases took seconds and hung the WASM worker).
    let mut patched = unknown_alias_indices(body);
    let mut body = patch_aliases(body, &patched);
    // Safety net: should patching change how later text tokenizes and expose another unknown
    // alias, fall back to patching one at a time, but only a bounded number of times.
    let mut retries = 0;
    loop {
        let mut b = Builder {
            src: &src,
            offset,
            patched: &patched,
            stack: Vec::new(),
            documents: Vec::new(),
            error: None,
        };
        match drive(&mut Parser::new_from_str(&body), &mut b) {
            Ok(()) => {
                if let Some(e) = b.error {
                    return Err(e);
                }
                return Ok(YamlDoc {
                    documents: b.documents,
                });
            }
            Err(e) if e.info() == "while parsing node, found unknown anchor" => {
                retries += 1;
                if retries > MAX_ALIAS_RETRIES {
                    return Err(YamlError {
                        message: "alias limit exceeded".into(),
                        position: Some(src.pos(e.marker().index() + offset)),
                    });
                }
                let idx = e.marker().index();
                let at = body.char_indices().nth(idx);
                match at {
                    Some((byte, '*')) if patched.insert(idx) => {
                        body.replace_range(byte..byte + 1, "x")
                    }
                    _ => return Err(scan_error(&src, offset, &e)),
                }
            }
            Err(e) => return Err(scan_error(&src, offset, &e)),
        }
    }
}

/// Unknown aliases the pre-pass missed that may still be patched by re-parsing (each re-parse
/// reads the whole stream). Not expected to be reached by any real file.
const MAX_ALIAS_RETRIES: usize = 64;

/// Char indices of the `*` of every alias whose anchor is not defined earlier in the stream,
/// exactly as yaml-rust2's parser decides "unknown anchor": anchors register in token order and,
/// with the event-by-event driver, are never cleared between documents. Stops at a scan error
/// (the real parse reports it).
fn unknown_alias_indices(body: &str) -> HashSet<usize> {
    use yaml_rust2::scanner::{Scanner, TokenType};
    let mut defined = HashSet::new();
    let mut unknown = HashSet::new();
    for tok in Scanner::new(body.chars()) {
        match tok.1 {
            TokenType::Anchor(name) => {
                defined.insert(name);
            }
            TokenType::Alias(name) if !defined.contains(&name) => {
                unknown.insert(tok.0.index());
            }
            _ => {}
        }
    }
    unknown
}

/// `body` with the `*` at each char index in `at` replaced by `x` (same length, one pass).
fn patch_aliases(body: &str, at: &HashSet<usize>) -> String {
    if at.is_empty() {
        return body.to_string();
    }
    body.chars()
        .enumerate()
        .map(|(i, c)| if c == '*' && at.contains(&i) { 'x' } else { c })
        .collect()
}

/// Collections may nest this deep; one more level is a parse error. Real manifests stay far below
/// it, and walks over the tree recurse once per level.
pub const MAX_DEPTH: usize = 1000;

/// Feeds every event of the stream to `b`, iteratively: `Parser::load` recurses once per nesting
/// level, which a hostile file could use to overflow the stack.
fn drive(parser: &mut Parser<std::str::Chars<'_>>, b: &mut Builder<'_>) -> Result<(), ScanError> {
    loop {
        let (ev, mark) = parser.next_token()?;
        let opens = matches!(ev, Event::SequenceStart(..) | Event::MappingStart(..));
        if opens && b.stack.len() >= MAX_DEPTH {
            return Err(ScanError::new(mark, "recursion limit exceeded"));
        }
        let end = ev == Event::StreamEnd;
        b.on_event(ev, mark);
        if end {
            return Ok(());
        }
    }
}

fn scan_error(src: &Src, offset: usize, e: &ScanError) -> YamlError {
    YamlError {
        message: e.info().to_string(),
        position: Some(src.pos(e.marker().index() + offset)),
    }
}

enum Frame {
    Seq(Option<String>, Vec<YamlNode>),
    Map {
        tag: Option<String>,
        pairs: Vec<(YamlNode, YamlNode)>,
        key: Option<YamlNode>,
        seen: HashSet<String>,
    },
}

struct Builder<'a> {
    src: &'a Src,
    offset: usize,
    patched: &'a HashSet<usize>,
    stack: Vec<Frame>,
    documents: Vec<YamlNode>,
    error: Option<YamlError>,
}

impl Builder<'_> {
    fn push_node(&mut self, node: YamlNode) {
        match self.stack.last_mut() {
            None => self.documents.push(node),
            Some(Frame::Seq(_, items)) => items.push(node),
            Some(Frame::Map {
                pairs, key, seen, ..
            }) => match key.take() {
                None => {
                    if let Some(c) = dup_canon(&node) {
                        if !seen.insert(c) && self.error.is_none() {
                            self.error = Some(YamlError {
                                message: "Map keys must be unique".into(),
                                position: node.range().map(|r| r.start),
                            });
                        }
                    }
                    *key = Some(node);
                }
                Some(k) => pairs.push((k, node)),
            },
        }
    }
}

impl MarkedEventReceiver for Builder<'_> {
    fn on_event(&mut self, ev: Event, mark: Marker) {
        match ev {
            Event::Scalar(value, style, _anchor, tag) => {
                let node = if self.patched.contains(&mark.index()) {
                    YamlNode {
                        tag: None,
                        kind: NodeKind::Alias,
                    }
                } else {
                    let tag = tag.map(tag_string);
                    let style = convert_style(style);
                    let range = if style == ScalarStyle::Plain && value.is_empty() {
                        None
                    } else {
                        let (s, e) =
                            scalar_span(self.src, &value, style, mark.index() + self.offset);
                        Some(Range {
                            start: self.src.pos(s),
                            end: self.src.pos(e),
                        })
                    };
                    let kind = resolve(&value, style, tag.as_deref());
                    YamlNode {
                        tag,
                        kind: NodeKind::Scalar(Scalar {
                            value,
                            style,
                            kind,
                            range,
                        }),
                    }
                };
                self.push_node(node);
            }
            Event::Alias(_) => self.push_node(YamlNode {
                tag: None,
                kind: NodeKind::Alias,
            }),
            Event::SequenceStart(_, tag) => {
                self.stack.push(Frame::Seq(tag.map(tag_string), Vec::new()))
            }
            Event::MappingStart(_, tag) => self.stack.push(Frame::Map {
                tag: tag.map(tag_string),
                pairs: Vec::new(),
                key: None,
                seen: HashSet::new(),
            }),
            Event::SequenceEnd | Event::MappingEnd => {
                let node = match self.stack.pop() {
                    Some(Frame::Seq(tag, items)) => YamlNode {
                        tag,
                        kind: NodeKind::Seq(items),
                    },
                    Some(Frame::Map { tag, pairs, .. }) => YamlNode {
                        tag,
                        kind: NodeKind::Map(pairs),
                    },
                    None => return,
                };
                self.push_node(node);
            }
            Event::Nothing
            | Event::StreamStart
            | Event::StreamEnd
            | Event::DocumentStart
            | Event::DocumentEnd => {}
        }
    }
}

fn tag_string(t: Tag) -> String {
    format!("{}{}", t.handle, t.suffix)
}

fn convert_style(s: TScalarStyle) -> ScalarStyle {
    match s {
        TScalarStyle::Plain => ScalarStyle::Plain,
        TScalarStyle::SingleQuoted => ScalarStyle::SingleQuoted,
        TScalarStyle::DoubleQuoted => ScalarStyle::DoubleQuoted,
        TScalarStyle::Literal => ScalarStyle::Literal,
        TScalarStyle::Folded => ScalarStyle::Folded,
    }
}

// ----- core-schema resolution (yaml v2 `schema/core` + `schema/common`) -----

const CORE: &str = "tag:yaml.org,2002:";

fn resolve(v: &str, style: ScalarStyle, tag: Option<&str>) -> ScalarKind {
    match tag.and_then(|t| t.strip_prefix(CORE)) {
        Some("null") if is_null(v) => ScalarKind::Null,
        Some("bool") => bool_value(v).map_or(ScalarKind::Str, ScalarKind::Bool),
        Some("int") if is_int(v) => ScalarKind::Int,
        Some("float") if is_int(v) || is_float(v) => ScalarKind::Float,
        _ if tag.is_some() => ScalarKind::Str, // `!!str`, `!`, unknown tags (TS: warning, string)
        _ if style != ScalarStyle::Plain => ScalarKind::Str,
        _ if is_null(v) => ScalarKind::Null,
        _ => match bool_value(v) {
            Some(b) => ScalarKind::Bool(b),
            None if is_int(v) => ScalarKind::Int,
            None if is_float(v) => ScalarKind::Float,
            None => ScalarKind::Str,
        },
    }
}

/// `^(?:~|[Nn]ull|NULL)?$`
fn is_null(v: &str) -> bool {
    matches!(v, "" | "~" | "null" | "Null" | "NULL")
}

/// `^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$`
fn bool_value(v: &str) -> Option<bool> {
    match v {
        "true" | "True" | "TRUE" => Some(true),
        "false" | "False" | "FALSE" => Some(false),
        _ => None,
    }
}

fn all_digits(s: &str, radix: u32) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_digit(radix))
}

fn strip_sign(v: &str) -> &str {
    v.strip_prefix(['-', '+']).unwrap_or(v)
}

/// `^0o[0-7]+$`, `^[-+]?[0-9]+$`, `^0x[0-9a-fA-F]+$`
fn is_int(v: &str) -> bool {
    v.strip_prefix("0o").is_some_and(|d| all_digits(d, 8))
        || v.strip_prefix("0x").is_some_and(|d| all_digits(d, 16))
        || all_digits(strip_sign(v), 10)
}

/// nan/inf, `^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$`, `^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$`
fn is_float(v: &str) -> bool {
    if matches!(v, ".nan" | ".NaN" | ".NAN") {
        return true;
    }
    let u = strip_sign(v);
    if matches!(u, ".inf" | ".Inf" | ".INF") {
        return true;
    }
    let (mantissa, exp) = match u.find(['e', 'E']) {
        Some(i) => (&u[..i], Some(&u[i + 1..])),
        None => (u, None),
    };
    let mantissa_ok = match mantissa.split_once('.') {
        Some(("", frac)) => all_digits(frac, 10),
        Some((int, frac)) => all_digits(int, 10) && (frac.is_empty() || all_digits(frac, 10)),
        None => exp.is_some() && all_digits(mantissa, 10),
    };
    mantissa_ok && exp.is_none_or(|e| all_digits(strip_sign(e), 10))
}

/// Numeric value of an int/float scalar (for key comparison and key paths).
fn number_value(v: &str) -> Option<f64> {
    if let Some(d) = v.strip_prefix("0o") {
        return u64::from_str_radix(d, 8).ok().map(|n| n as f64);
    }
    if let Some(d) = v.strip_prefix("0x") {
        return u64::from_str_radix(d, 16).ok().map(|n| n as f64);
    }
    match strip_sign(v) {
        ".nan" | ".NaN" | ".NAN" => Some(f64::NAN),
        ".inf" | ".Inf" | ".INF" => Some(if v.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        }),
        _ => v.parse().ok(),
    }
}

/// Canonical form for TS duplicate-key detection (`a.value === b.value` for scalar keys).
/// `None` for keys that can never collide (collections, aliases, NaN).
fn dup_canon(k: &YamlNode) -> Option<String> {
    let s = k.as_scalar()?;
    Some(match s.kind {
        ScalarKind::Null => "n".into(),
        ScalarKind::Bool(b) => format!("b{b}"),
        ScalarKind::Int | ScalarKind::Float => {
            let n = number_value(&s.value)?;
            if n.is_nan() {
                return None;
            }
            format!("#{n:?}")
        }
        ScalarKind::Str => format!("s{}", s.value),
    })
}

// ----- source positions -----

/// Char index -> UTF-16 offset table plus a TS-compatible `positionAt`.
struct Src {
    chars: Vec<char>,
    /// UTF-16 offset of each char, plus the total length at the end.
    u16: Vec<usize>,
    /// UTF-16 offsets of every `\n`.
    nl_u16: Vec<usize>,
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

    /// Port of `positionAt` in packages/core/src/detectors/util/position.ts: the line is the
    /// number of `\n` before the offset; the column counts UTF-16 units from the line start.
    fn pos(&self, char_idx: usize) -> Position {
        let off = self.u16[char_idx.min(self.chars.len())];
        let line = self.nl_u16.partition_point(|&n| n < off);
        let line_start = if line == 0 {
            0
        } else {
            self.nl_u16[line - 1] + 1
        };
        Position {
            line: line as u32,
            character: (off - line_start) as u32,
        }
    }

    fn at(&self, i: usize) -> Option<char> {
        self.chars.get(i).copied()
    }
}

fn is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

/// `[start, end)` char span of a scalar matching TS `scalarRange`, from yaml-rust2's start
/// marker (`start`, a char index) plus a re-scan of the source.
fn scalar_span(src: &Src, value: &str, style: ScalarStyle, start: usize) -> (usize, usize) {
    match style {
        // The marker sits on the opening quote; scan to the closing one.
        ScalarStyle::DoubleQuoted => {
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
        ScalarStyle::SingleQuoted => {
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
        ScalarStyle::Literal | ScalarStyle::Folded => block_span(src, start),
        // Plain scalars have no escapes, so the source matches the value except where folding
        // turned (whitespace + line breaks + indentation) into ' ' or '\n'.
        ScalarStyle::Plain => {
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
                    _ => break,
                }
            }
            (start, i)
        }
    }
}

/// Block scalar span. yaml-rust2 marks the first *content* char; TS starts at the `|`/`>`
/// indicator. End: keep (`+`) -> start of the first later non-blank line indented less than the
/// content (or EOF); clip/strip -> just after the last content line's line break.
fn block_span(src: &Src, mark: usize) -> (usize, usize) {
    let start = block_header(src, mark);
    let mut i = start + 1;
    let mut keep = false;
    while src
        .at(i)
        .is_some_and(|c| c.is_ascii_digit() || c == '+' || c == '-')
    {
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
            Some('\n' | '\r') => {}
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

/// Index of the `|`/`>` indicator for a block scalar whose content starts at `mark`: on the
/// nearest preceding non-blank line, the last indicator followed only by `[0-9+-]*` and then
/// whitespace, a comment or EOL. Known gap: a `|`/`>` followed by a space inside a quoted key on
/// that line could be picked instead (no detector input does this).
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
            return mark;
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
            break;
        }
        if c == '|' || c == '>' {
            let mut j = k + 1;
            while src
                .at(j)
                .is_some_and(|d| d.is_ascii_digit() || d == '+' || d == '-')
            {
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
