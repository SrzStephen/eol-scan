use eol_core::position::{find_on_line, range_at, utf16_col};
use eol_core::types::{Position, Range};

fn r(sl: u32, sc: u32, el: u32, ec: u32) -> Range {
    Range {
        start: Position {
            line: sl,
            character: sc,
        },
        end: Position {
            line: el,
            character: ec,
        },
    }
}

#[test]
fn utf16_col_counts_code_units() {
    assert_eq!(utf16_col("é😀x", 6), 3);
    assert_eq!(utf16_col("abc", 2), 2);
    assert_eq!(utf16_col("é😀x", 2), 1);
    assert_eq!(utf16_col("é😀x", 99), 4);
}

#[test]
fn range_at_basic_and_multibyte() {
    assert_eq!(range_at("a\nfoo bar", 1, 4, 3), r(1, 4, 1, 7));
    // line "é😀x": x is at byte 6, utf16 col 3
    assert_eq!(range_at("é😀x", 0, 6, 1), r(0, 3, 0, 4));
}

#[test]
fn find_on_line_lf_and_crlf() {
    assert_eq!(find_on_line("a\nfoo: 18\n", 1, "18"), Some(r(1, 5, 1, 7)));
    assert_eq!(
        find_on_line("a\r\nfoo: 18\r\nz", 1, "18"),
        Some(r(1, 5, 1, 7))
    );
    assert_eq!(find_on_line("a\r\nfoo\r\n", 1, "\r"), None);
    assert_eq!(find_on_line("a\r\nfoo\r\n", 1, "bar"), None);
    assert_eq!(find_on_line("a\n", 5, "a"), None);
}

#[test]
fn range_at_on_crlf_line() {
    assert_eq!(range_at("a\r\nfoo bar\r\n", 1, 4, 3), r(1, 4, 1, 7));
}

#[test]
fn find_on_line_non_bmp() {
    assert_eq!(find_on_line("😀 node:18", 0, "18"), Some(r(0, 8, 0, 10)));
}

#[test]
fn find_on_line_last_line_without_newline() {
    assert_eq!(find_on_line("a\nfoo", 1, "oo"), Some(r(1, 1, 1, 3)));
}
