//! Java version normalisation and findings shared by the Maven and Gradle detectors.

use super::line_index::LineIndex;
use super::{js_trim, re};
use crate::detectors::types::{Finding, SourceFile};
use crate::types::{Ecosystem, Source};

/// `1.8` / `1_8` -> `8`, `17` -> `17`; anything else (property references, ranges) is not a version.
pub fn normalize_java_version(raw: &str) -> Option<String> {
    re!(r"^(?:1[._])?(\d+)$")
        .captures(js_trim(raw))
        .and_then(|m| m.get(1))
        .map(|m| m.as_str().to_string())
}

/// `raw` is the token exactly as written in the file, starting at byte `start`.
pub fn java_finding(
    detector: &str,
    file: &SourceFile,
    ix: &LineIndex,
    raw: &str,
    start: usize,
    context: String,
) -> Finding {
    let mut f = Finding::new(
        detector,
        Ecosystem::Runtime,
        "java",
        raw,
        Source::Range,
        &file.path,
        ix.range(start, start + raw.len()),
        context,
    );
    f.product = Some("eclipse-temurin".into());
    f.version = normalize_java_version(raw);
    f
}

/// Replace every character of each `open .. close` span (shortest, non-overlapping; an
/// unterminated `open` is left alone) with spaces, keeping byte offsets (and `\r` / `\n`) stable.
/// A multi-byte character becomes several spaces (offsets are bytes).
pub fn blank_delimited(text: &str, open: &str, close: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(s) = rest.find(open) {
        let after = s + open.len();
        let Some(e) = rest[after..].find(close) else {
            break;
        };
        let end = after + e + close.len();
        out.push_str(&rest[..s]);
        blank_into(&mut out, &rest[s..end]);
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// Blank from each `open` to the end of its line (`open[^\r\n]*`).
pub fn blank_to_eol(text: &str, open: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(s) = rest.find(open) {
        let len = rest[s..].find(['\r', '\n']).unwrap_or(rest.len() - s);
        out.push_str(&rest[..s]);
        blank_into(&mut out, &rest[s..s + len]);
        rest = &rest[s + len..];
    }
    out.push_str(rest);
    out
}

fn blank_into(out: &mut String, span: &str) {
    for b in span.bytes() {
        out.push(if b == b'\r' || b == b'\n' {
            b as char
        } else {
            ' '
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes() {
        assert_eq!(normalize_java_version("1.8").as_deref(), Some("8"));
        assert_eq!(normalize_java_version("1_8").as_deref(), Some("8"));
        assert_eq!(normalize_java_version("17").as_deref(), Some("17"));
        assert_eq!(normalize_java_version("1").as_deref(), Some("1"));
        assert_eq!(normalize_java_version("${x}"), None);
        assert_eq!(normalize_java_version("1.8.0"), None);
    }

    #[test]
    fn blanking_keeps_offsets_and_newlines() {
        let t = "a<!--é\n-->b<!-- open";
        let b = blank_delimited(t, "<!--", "-->");
        assert_eq!(b.len(), t.len());
        assert_eq!(b, "a      \n   b<!-- open");
        let t = "x//é\r\ny//z";
        assert_eq!(blank_to_eol(t, "//"), "x    \r\ny   ");
    }
}
