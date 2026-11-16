//! A small JSONC parser with source offsets: the subset of `jsonc-parser`'s `parseTree` that the
//! devcontainer detector needs. Accepts exactly what `jsonc-parser` accepts without errors when
//! called with `allowTrailingComma: true` (comments allowed, trailing commas allowed).

#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    Object(Vec<(String, Node)>),
    Array(Vec<Node>),
    /// Decoded string value.
    Str(String),
    /// Number, `true`, `false` or `null`.
    Other,
}

/// A value with its byte span `[start, end)` in the source (strings include their quotes).
#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
}

/// First syntax problem, named like `jsonc-parser`'s `printParseErrorCode`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsoncError {
    pub code: &'static str,
    pub offset: usize,
}

type Res<T> = Result<T, JsoncError>;

const MAX_DEPTH: usize = 500;

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Colon,
    Comma,
    Str(String),
    /// Number, `true`, `false`, `null`.
    Other,
    Eof,
}

/// jsonc-parser's `isWhiteSpace` (not including line breaks).
fn is_ws(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\u{0B}' | '\u{0C}' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// `isUnknownContentCharacter`: continues an unquoted word.
fn is_word_char(c: char) -> bool {
    !is_ws(c)
        && !matches!(
            c,
            '\n' | '\r' | '}' | ']' | '{' | '[' | '"' | ':' | ',' | '/'
        )
}

struct Parser<'a> {
    allow_trailing_comma: bool,
    text: &'a str,
    pos: usize,
    tok: Tok,
    start: usize,
    end: usize,
}

impl Parser<'_> {
    fn err<T>(&self, code: &'static str, offset: usize) -> Res<T> {
        Err(JsoncError { code, offset })
    }

    fn peek(&self) -> Option<char> {
        self.text[self.pos..].chars().next()
    }

    /// Scan the next significant token into `self.tok` (comments and whitespace skipped).
    fn advance(&mut self) -> Res<()> {
        loop {
            let Some(c) = self.peek() else {
                self.tok = Tok::Eof;
                self.start = self.text.len();
                self.end = self.start;
                return Ok(());
            };
            self.start = self.pos;
            if is_ws(c) || c == '\n' || c == '\r' {
                self.pos += c.len_utf8();
                continue;
            }
            self.pos += c.len_utf8();
            let tok = match c {
                '/' => match self.text[self.pos..].chars().next() {
                    Some('/') => {
                        while let Some(c) = self.peek() {
                            if c == '\n' || c == '\r' {
                                break;
                            }
                            self.pos += c.len_utf8();
                        }
                        continue;
                    }
                    Some('*') => match self.text[self.pos + 1..].find("*/") {
                        Some(i) => {
                            self.pos += 1 + i + 2;
                            continue;
                        }
                        None => return self.err("UnexpectedEndOfComment", self.text.len()),
                    },
                    _ => return self.err("InvalidSymbol", self.start),
                },
                '{' => Tok::LBrace,
                '}' => Tok::RBrace,
                '[' => Tok::LBracket,
                ']' => Tok::RBracket,
                ':' => Tok::Colon,
                ',' => Tok::Comma,
                '"' => Tok::Str(self.scan_string()?),
                '-' | '0'..='9' => {
                    self.scan_number(c)?;
                    Tok::Other
                }
                _ => {
                    while let Some(c) = self.peek().filter(|&c| is_word_char(c)) {
                        self.pos += c.len_utf8();
                    }
                    match &self.text[self.start..self.pos] {
                        "true" | "false" | "null" => Tok::Other,
                        _ => return self.err("InvalidSymbol", self.start),
                    }
                }
            };
            self.tok = tok;
            self.end = self.pos;
            return Ok(());
        }
    }

    /// `self.pos` is just after the opening quote.
    fn scan_string(&mut self) -> Res<String> {
        let mut units: Vec<u16> = Vec::new();
        loop {
            let Some(c) = self.peek() else {
                return self.err("UnexpectedEndOfString", self.pos);
            };
            let at = self.pos;
            self.pos += c.len_utf8();
            match c {
                '"' => return Ok(String::from_utf16_lossy(&units)),
                '\\' => {
                    let Some(e) = self.peek() else {
                        return self.err("UnexpectedEndOfString", self.pos);
                    };
                    self.pos += e.len_utf8();
                    let ch = match e {
                        '"' => '"',
                        '\\' => '\\',
                        '/' => '/',
                        'b' => '\u{8}',
                        'f' => '\u{C}',
                        'n' => '\n',
                        'r' => '\r',
                        't' => '\t',
                        'u' => {
                            let hex = self.text.get(self.pos..self.pos + 4);
                            let Some(v) = hex
                                .filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))
                                .and_then(|h| u16::from_str_radix(h, 16).ok())
                            else {
                                return self.err("InvalidUnicode", at);
                            };
                            self.pos += 4;
                            units.push(v);
                            continue;
                        }
                        _ => return self.err("InvalidEscapeCharacter", at),
                    };
                    let mut buf = [0u16; 2];
                    units.extend_from_slice(ch.encode_utf16(&mut buf));
                }
                c if (c as u32) <= 0x1F => {
                    return if c == '\n' || c == '\r' {
                        self.err("UnexpectedEndOfString", at)
                    } else {
                        self.err("InvalidCharacter", at)
                    };
                }
                c => {
                    let mut buf = [0u16; 2];
                    units.extend_from_slice(c.encode_utf16(&mut buf));
                }
            }
        }
    }

    /// `first` (a `-` or digit) is already consumed. Port of the jsonc-parser scanner's `scanNumber`.
    fn scan_number(&mut self, first: char) -> Res<()> {
        let b = self.text.as_bytes();
        let digit = |p: usize| b.get(p).is_some_and(u8::is_ascii_digit);
        if first == '-' {
            if !digit(self.pos) {
                return self.err("InvalidSymbol", self.start);
            }
            self.pos += 1; // the first digit
        }
        // `first` or the digit after `-` is a digit; a leading 0 takes no further digits.
        let lead = b[self.pos - 1];
        if lead != b'0' {
            while digit(self.pos) {
                self.pos += 1;
            }
        }
        if b.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if digit(self.pos) {
                while digit(self.pos) {
                    self.pos += 1;
                }
            } else {
                return self.err("UnexpectedEndOfNumber", self.pos);
            }
        }
        if matches!(b.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(b.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if digit(self.pos) {
                while digit(self.pos) {
                    self.pos += 1;
                }
            } else {
                return self.err("UnexpectedEndOfNumber", self.pos);
            }
        }
        Ok(())
    }

    fn parse_value(&mut self, depth: usize) -> Res<Node> {
        if depth > MAX_DEPTH {
            return self.err("ValueExpected", self.start);
        }
        let start = self.start;
        match std::mem::replace(&mut self.tok, Tok::Eof) {
            Tok::Str(s) => {
                let end = self.end;
                self.advance()?;
                Ok(Node {
                    kind: Kind::Str(s),
                    start,
                    end,
                })
            }
            Tok::Other => {
                let end = self.end;
                self.advance()?;
                Ok(Node {
                    kind: Kind::Other,
                    start,
                    end,
                })
            }
            Tok::LBrace => self.parse_object(start, depth),
            Tok::LBracket => self.parse_array(start, depth),
            _ => self.err("ValueExpected", start),
        }
    }

    fn parse_object(&mut self, start: usize, depth: usize) -> Res<Node> {
        self.advance()?;
        let mut props = Vec::new();
        let mut needs_comma = false;
        while !matches!(self.tok, Tok::RBrace | Tok::Eof) {
            if self.tok == Tok::Comma {
                if !needs_comma {
                    return self.err("ValueExpected", self.start);
                }
                self.advance()?;
                if self.tok == Tok::RBrace && self.allow_trailing_comma {
                    break; // trailing comma
                }
            } else if needs_comma {
                return self.err("CommaExpected", self.start);
            }
            let Tok::Str(key) = std::mem::replace(&mut self.tok, Tok::Eof) else {
                return self.err("PropertyNameExpected", self.start);
            };
            self.advance()?;
            if self.tok != Tok::Colon {
                return self.err("ColonExpected", self.start);
            }
            self.advance()?;
            let v = self.parse_value(depth + 1)?;
            props.push((key, v));
            needs_comma = true;
        }
        if self.tok != Tok::RBrace {
            return self.err("CloseBraceExpected", self.start);
        }
        let end = self.end;
        self.advance()?;
        Ok(Node {
            kind: Kind::Object(props),
            start,
            end,
        })
    }

    fn parse_array(&mut self, start: usize, depth: usize) -> Res<Node> {
        self.advance()?;
        let mut items = Vec::new();
        let mut needs_comma = false;
        while !matches!(self.tok, Tok::RBracket | Tok::Eof) {
            if self.tok == Tok::Comma {
                if !needs_comma {
                    return self.err("ValueExpected", self.start);
                }
                self.advance()?;
                if self.tok == Tok::RBracket && self.allow_trailing_comma {
                    break; // trailing comma
                }
            } else if needs_comma {
                return self.err("CommaExpected", self.start);
            }
            items.push(self.parse_value(depth + 1)?);
            needs_comma = true;
        }
        if self.tok != Tok::RBracket {
            return self.err("CloseBracketExpected", self.start);
        }
        let end = self.end;
        self.advance()?;
        Ok(Node {
            kind: Kind::Array(items),
            start,
            end,
        })
    }
}

/// Parses `text` (a single JSON value), allowing comments and trailing commas (TS
/// `parseTree(text, errors, { allowTrailingComma: true })`). Empty content is `ValueExpected`.
pub fn parse_jsonc(text: &str) -> Result<Node, JsoncError> {
    parse_with(text, true)
}

/// Like [`parse_jsonc`] but with `jsonc-parser`'s default options: comments are accepted, a
/// trailing comma is an error (TS `parseTree(text, errors)`).
pub fn parse_json(text: &str) -> Result<Node, JsoncError> {
    parse_with(text, false)
}

fn parse_with(text: &str, allow_trailing_comma: bool) -> Result<Node, JsoncError> {
    let mut p = Parser {
        allow_trailing_comma,
        text,
        pos: 0,
        tok: Tok::Eof,
        start: 0,
        end: 0,
    };
    p.advance()?;
    let v = p.parse_value(0)?;
    if p.tok != Tok::Eof {
        return p.err("EndOfFileExpected", p.start);
    }
    Ok(v)
}

impl Node {
    /// Value of the first property named `key` (TS `findNodeAtLocation(node, [key])`); `None`
    /// when this is not an object.
    pub fn get(&self, key: &str) -> Option<&Node> {
        self.as_object()?
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub fn as_object(&self) -> Option<&[(String, Node)]> {
        match &self.kind {
            Kind::Object(p) => Some(p),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Node]> {
        match &self.kind {
            Kind::Array(a) => Some(a),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match &self.kind {
            Kind::Str(s) => Some(s),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_mode_rejects_trailing_commas() {
        assert!(parse_json("{\"a\":1,}").is_err());
        assert!(parse_json("[1,]").is_err());
        assert!(parse_json("// c\n{\"a\":[1]}").is_ok());
        assert!(parse_jsonc("{\"a\":1,}").is_ok());
    }

    fn ok(t: &str) -> Node {
        parse_jsonc(t).unwrap_or_else(|e| panic!("{t:?}: {e:?}"))
    }

    fn code(t: &str) -> &'static str {
        parse_jsonc(t).expect_err(t).code
    }

    #[test]
    fn accepts_json_comments_and_trailing_commas() {
        for t in [
            "{}",
            "[]",
            "  {\"a\": 1, \"b\": [1, 2.5e-3, -0, true, false, null, \"x\"],}  ",
            "// c\n{ /* c */ \"a\" /* c */ : /* c */ 1 // c\n}\n",
            "[1,2,]",
            "\u{FEFF}{\"a\":1}",
            "{\"a\":\"\\u00e9\\n\\\"\\/\\\\\\b\\f\\r\\t\"}",
            "\"s\"",
            "12",
            "true",
            "{\"a\":{\"b\":[{}]}}",
            "{\"a\":1}\n\n// trailing comment",
            "{\"a\":1}/* x */",
        ] {
            ok(t);
        }
    }

    #[test]
    fn rejects_what_jsonc_parser_reports() {
        assert_eq!(code(""), "ValueExpected");
        assert_eq!(code("  // only a comment\n"), "ValueExpected");
        assert_eq!(code("{"), "CloseBraceExpected");
        assert_eq!(code("[1"), "CloseBracketExpected");
        assert_eq!(code("{\"a\":1 \"b\":2}"), "CommaExpected");
        assert_eq!(code("[1 2]"), "CommaExpected");
        assert_eq!(code("{\"a\" 1}"), "ColonExpected");
        assert_eq!(code("{a:1}"), "InvalidSymbol");
        assert_eq!(code("{1:2}"), "PropertyNameExpected");
        assert_eq!(code("{\"a\":}"), "ValueExpected");
        assert_eq!(code("{,}"), "ValueExpected");
        assert_eq!(code("[,]"), "ValueExpected");
        assert_eq!(code("{\"a\":1,,}"), "PropertyNameExpected");
        assert_eq!(code("{} {}"), "EndOfFileExpected");
        assert_eq!(code("{}}"), "EndOfFileExpected");
        assert_eq!(code("{'a':1}"), "InvalidSymbol");
        assert_eq!(code("[truex]"), "InvalidSymbol");
        assert_eq!(code("[01]"), "CommaExpected");
        assert_eq!(code("[1.]"), "UnexpectedEndOfNumber");
        assert_eq!(code("[1e]"), "UnexpectedEndOfNumber");
        assert_eq!(code("[-]"), "InvalidSymbol");
        assert_eq!(code("\"abc"), "UnexpectedEndOfString");
        assert_eq!(code("\"a\nb\""), "UnexpectedEndOfString");
        assert_eq!(code("\"a\u{1}b\""), "InvalidCharacter");
        assert_eq!(code("\"\\x\""), "InvalidEscapeCharacter");
        assert_eq!(code("\"\\u12\""), "InvalidUnicode");
        assert_eq!(code("/* open"), "UnexpectedEndOfComment");
        assert_eq!(code("/ 1"), "InvalidSymbol");
    }

    #[test]
    fn tree_offsets_and_values() {
        let t = "{ \"image\": \"a\\u00e9b\", \"n\": [1] }";
        let n = ok(t);
        let Kind::Object(props) = &n.kind else {
            panic!()
        };
        assert_eq!(props[0].0, "image");
        assert_eq!(props[0].1.kind, Kind::Str("aéb".into()));
        assert_eq!(&t[props[0].1.start..props[0].1.end], "\"a\\u00e9b\"");
        assert!(matches!(props[1].1.kind, Kind::Array(_)));
        assert_eq!((n.start, n.end), (0, t.len()));
    }

    #[test]
    fn lone_surrogate_escape_does_not_panic() {
        let n = ok("\"\\ud800\"");
        assert!(matches!(n.kind, Kind::Str(_)));
    }

    #[test]
    fn deep_nesting_is_an_error_not_a_stack_overflow() {
        let t = "[".repeat(100_000);
        assert!(parse_jsonc(&t).is_err());
        let t = format!("{}{}", "[".repeat(100), "]".repeat(100));
        assert!(parse_jsonc(&t).is_ok());
    }
}
