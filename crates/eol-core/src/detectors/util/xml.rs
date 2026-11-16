//! Well-formedness check standing in for fast-xml-parser's `XMLValidator.validate` (TS maven and
//! dotnet-project detectors throw `Invalid XML: ...` when it fails). Offsets are not needed: the
//! detectors scan the text with regexes, as the TS ones do.
//!
//! Mirrors the validator's observable behaviour on common inputs: mismatched or unclosed tags,
//! text before the root, valueless or repeated attributes and an empty document are errors;
//! several roots, trailing text, DOCTYPE and unknown entities (`&bogus;`) are accepted. Exotic
//! inputs (e.g. a bare `&` in text) may differ.

use quick_xml::events::Event;
use quick_xml::Reader;

fn valid_name(name: &str) -> bool {
    match name.as_bytes().first() {
        Some(&b) => b.is_ascii_alphabetic() || b == b'_' || b == b':' || b >= 0x80,
        None => false,
    }
}

/// `Err(message)` when `text` is not well-formed XML.
pub fn validate(text: &str) -> Result<(), String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut reader = Reader::from_str(text);
    let mut depth = 0usize;
    let mut roots = 0usize;
    loop {
        match reader.read_event() {
            Err(e) => return Err(e.to_string()),
            Ok(Event::Eof) => break,
            Ok(ev) => match ev {
                Event::Start(ref e) | Event::Empty(ref e) => {
                    if !valid_name(e.name().into_inner()) {
                        return Err(format!(
                            "Tag '{}' is an invalid name.",
                            e.name().into_inner()
                        ));
                    }
                    for a in e.attributes() {
                        a.map_err(|e| e.to_string())?;
                    }
                    if depth == 0 {
                        roots += 1;
                    }
                    if matches!(ev, Event::Start(_)) {
                        depth += 1;
                    }
                }
                Event::End(_) => {
                    // quick-xml already checked the name against the open element.
                    depth = depth.saturating_sub(1);
                }
                Event::Text(ref t)
                    if depth == 0
                        && roots == 0
                        && t.as_ref().bytes().any(|b| !b.is_ascii_whitespace()) =>
                {
                    return Err("Text is not expected before the start tag.".into());
                }
                _ => {}
            },
        }
    }
    if depth > 0 {
        return Err("Unclosed tag.".into());
    }
    if roots == 0 {
        return Err("Start tag expected.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate;

    #[test]
    fn agrees_with_fast_xml_parser_on_common_cases() {
        for ok in [
            "<a/>",
            "<a></a>",
            "<a></a><b/>",
            "<a/>text",
            "<?xml version=\"1.0\"?><a/>",
            "\u{feff}<a/>",
            "<!-- c --><a/>",
            "<!DOCTYPE x><a/>",
            "<a>&bogus;</a>",
            "<a><![CDATA[ x < y ]]></a>",
            "<a b='1'></a>",
            "<a\n/>",
            "<a:b/>",
        ] {
            assert_eq!(validate(ok), Ok(()), "{ok:?}");
        }
        for bad in [
            "",
            "   ",
            "<a><b></a>",
            "<a>",
            "text<a/>",
            "<a b>x</a>",
            "<a b=\"1\" b=\"2\"/>",
            "<a b=1/>",
            "<a></b>",
            "</a>",
            "<1a/>",
            "<a><!-- x</a>",
            "<project><properties></project>",
        ] {
            assert!(validate(bad).is_err(), "{bad:?}");
        }
    }
}
