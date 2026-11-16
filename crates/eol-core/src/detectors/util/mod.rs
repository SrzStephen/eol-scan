//! Helpers shared by detectors: JS-flavoured regexes and whitespace, line splitting, alias tables.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

use super::types::{DetectContext, DetectResult, Detector, SourceFile};
use crate::catalog::aliases_json;

pub mod java_version;
pub mod json_deps;
pub mod line_index;
pub mod manifest_anchor;
pub mod xml;

/// A [`Detector`] that is a plain function, for detectors without state.
pub struct FnDetector {
    pub id: &'static str,
    pub globs: &'static [&'static str],
    pub examples: &'static [&'static str],
    pub f: fn(&SourceFile, &dyn DetectContext) -> DetectResult,
}

impl Detector for FnDetector {
    fn id(&self) -> &str {
        self.id
    }
    fn globs(&self) -> &[&str] {
        self.globs
    }
    fn examples(&self) -> &[&str] {
        self.examples
    }
    fn detect(&self, file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
        (self.f)(file, ctx)
    }
}

/// Directory part of a `/`-separated path (`''` when there is none).
pub fn dir_of(file: &str) -> &str {
    file.rfind('/').map_or("", |i| &file[..i])
}

/// `dir/name`, or just `name` when `dir` is empty.
pub fn join_path(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// JS `\s` characters, as the inside of a regex character class.
const WS_INNER: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// JS `\s` (differs from Rust's: U+FEFF is whitespace, U+0085 is not).
pub fn is_js_ws(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// JS `String.prototype.trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_ws)
}

/// JS `String.prototype.trimStart`.
pub fn js_trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_ws)
}

/// Compile a JS-syntax pattern: `\s \S \w \d` and `.` get their JS (ASCII / non-Unicode) meaning.
/// Patterns are static, so a bad one panics at first use (covered by tests).
pub fn js_re(pattern: &str) -> Regex {
    let mut out = String::new();
    let mut in_class = false;
    let mut it = pattern.chars();
    while let Some(c) = it.next() {
        match c {
            '\\' => {
                let Some(n) = it.next() else {
                    out.push('\\');
                    break;
                };
                match (n, in_class) {
                    ('s', false) => out.push_str(&format!("[{WS_INNER}]")),
                    ('s', true) => out.push_str(WS_INNER),
                    ('S', false) => out.push_str(&format!("[^{WS_INNER}]")),
                    ('w', false) => out.push_str("[A-Za-z0-9_]"),
                    ('w', true) => out.push_str("A-Za-z0-9_"),
                    ('d', false) => out.push_str("[0-9]"),
                    ('d', true) => out.push_str("0-9"),
                    _ => {
                        out.push('\\');
                        out.push(n);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '.' if !in_class => out.push_str(r"[^\n\r\x{2028}\x{2029}]"),
            _ => out.push(c),
        }
    }
    Regex::new(&out).expect("static detector regex")
}

/// A lazily compiled JS-syntax regex (see [`js_re`]).
macro_rules! re {
    ($p:expr) => {{
        static R: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        R.get_or_init(|| $crate::detectors::util::js_re($p))
    }};
}
pub(crate) use re;

/// JS `/^(["'])(.*)\1$/` unquote: strips one matching pair of quotes.
pub fn unquote(s: &str) -> &str {
    let mut chars = s.chars();
    let (Some(first), Some(last)) = (chars.next(), s.chars().next_back()) else {
        return s;
    };
    if s.len() < 2 || first != last || !(first == '"' || first == '\'') {
        return s;
    }
    let inner = &s[1..s.len() - 1];
    if inner
        .chars()
        .any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
    {
        return s;
    }
    inner
}

pub fn base_name(p: &str) -> &str {
    p.rfind('/').map_or(p, |i| &p[i + 1..])
}

pub struct Line<'a> {
    /// 0-based line number.
    pub n: u32,
    /// Text without its terminator (`\n` or `\r\n`).
    pub text: &'a str,
}

/// All lines of `text`, including the final (possibly empty) one, like the TS `lines()`.
pub fn lines(text: &str) -> Vec<Line<'_>> {
    text.split('\n')
        .enumerate()
        .map(|(n, l)| Line {
            n: n as u32,
            text: l.strip_suffix('\r').unwrap_or(l),
        })
        .collect()
}

/// (0-based line, byte offset within the line) of byte `offset` of `text`.
pub fn line_col(text: &str, offset: usize) -> (u32, usize) {
    let head = &text.as_bytes()[..offset.min(text.len())];
    let line = head.iter().filter(|&&b| b == b'\n').count();
    let start = head.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    (line as u32, head.len() - start)
}

type AliasTable = HashMap<String, HashMap<String, String>>;

/// One section (`runtime`, `javaVendors`, ...) of the embedded `aliases.json`.
pub fn alias_section(section: &str) -> &'static HashMap<String, String> {
    static TABLE: OnceLock<AliasTable> = OnceLock::new();
    static EMPTY: OnceLock<HashMap<String, String>> = OnceLock::new();
    let t = TABLE.get_or_init(|| {
        let mut out = AliasTable::new();
        if let Some(top) = aliases_json().as_object() {
            for (k, v) in top {
                if let Some(m) = v.as_object() {
                    out.insert(
                        k.clone(),
                        m.iter()
                            .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                            .collect(),
                    );
                }
            }
        }
        out
    });
    t.get(section)
        .unwrap_or_else(|| EMPTY.get_or_init(HashMap::new))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_ws_includes_bom_not_nel() {
        assert!(is_js_ws('\u{FEFF}'));
        assert!(!is_js_ws('\u{85}'));
        assert_eq!(js_trim("\u{FEFF} x \u{85}"), "x \u{85}");
    }

    #[test]
    fn regex_translation() {
        let r = js_re(r"^(\s*)(\S+)");
        let c = r.captures("\u{FEFF}  a\u{85}b c").unwrap();
        assert_eq!(&c[1], "\u{FEFF}  ");
        assert_eq!(&c[2], "a\u{85}b");
        assert!(!js_re(r"^\w+$").is_match("é"));
        assert!(!js_re(r"^\d$").is_match("٣"));
        assert!(!js_re("^.$").is_match("\r"));
        assert!(js_re(r"^[\w.-]+$").is_match("a.b-c_d"));
    }

    #[test]
    fn unquote_matches_pair_only() {
        assert_eq!(unquote("\"a\""), "a");
        assert_eq!(unquote("'a'"), "a");
        assert_eq!(unquote("\"a'"), "\"a'");
        assert_eq!(unquote("\""), "\"");
        assert_eq!(unquote("é"), "é");
    }

    #[test]
    fn lines_and_line_col() {
        let l = lines("a\r\nb\n");
        assert_eq!(l.iter().map(|l| l.text).collect::<Vec<_>>(), ["a", "b", ""]);
        assert_eq!(line_col("a\nbé\nc", 5), (1, 3));
    }

    #[test]
    fn alias_sections() {
        assert_eq!(alias_section("runtime").get("node").unwrap(), "nodejs");
        assert!(alias_section("nope").is_empty());
    }
}
