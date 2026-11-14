//! Port of `detectors/ruby-manifest.ts`: `ruby` and `gem` lines of a `Gemfile`.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::line_index::LineIndex;
use super::util::{js_trim, re, FnDetector};
use crate::ranges::{lower_bound, RangeFlavor};
use crate::types::{Ecosystem, Source};

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    // TS: /^\s*(?:(ruby)\b|gem\s*\(?\s*(["'])([^"']+)\2)\s*,?\s*\(?/ (the back-reference is
    // spelled as one alternative per quote; `\b` is ASCII, as in JS).
    let head = re!(r#"^\s*(?:(ruby)(?-u:\b)|gem\s*\(?\s*(?:"([^"']+)"|'([^"']+)'))\s*,?\s*\(?"#);
    let comment = re!(r"\s#.*$");
    let string = re!(r#""([^"']*)"|'([^"']*)'"#);
    let constraint = re!(r"^\s*(?:~>|>=|<=|!=|[<>=])?\s*\d[\w.]*\s*$");
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    let mut offset = 0;
    for line in file.text.split('\n') {
        let base = offset;
        offset += line.len() + 1;
        let Some(m) = head.captures(line) else {
            continue;
        };
        let is_ruby = m.get(1).is_some();
        let gem = m.get(2).or_else(|| m.get(3)).map_or("", |g| g.as_str());
        let head_len = m.get(0).map_or(0, |g| g.end());
        let args = comment.replace(&line[head_len..], "");
        let strings: Vec<(&str, usize)> = string
            .captures_iter(&args)
            .filter_map(|s| {
                let g = s.get(1).or_else(|| s.get(2))?;
                Some((g.as_str(), base + head_len + g.start()))
            })
            .filter(|(t, _)| constraint.is_match(t))
            .collect();
        let (Some(first), Some(last)) = (strings.first(), strings.last()) else {
            continue;
        };
        let raw = strings
            .iter()
            .map(|(t, _)| js_trim(t))
            .collect::<Vec<_>>()
            .join(", ");
        let (eco, name, context) = if is_ruby {
            (Ecosystem::Runtime, "ruby", format!("Gemfile ruby {raw}"))
        } else {
            (Ecosystem::Gem, gem, format!("Gemfile gem {gem} {raw}"))
        };
        let mut f = Finding::new(
            "gemfile",
            eco,
            name,
            raw.clone(),
            Source::Range,
            &file.path,
            ix.range(first.1, last.1 + last.0.len()),
            context,
        );
        if is_ruby {
            f.product = Some("ruby".into());
        } else {
            f.optional = true;
        }
        f.version = lower_bound(&raw, RangeFlavor::Ruby);
        out.push(f);
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "gemfile",
        globs: &["**/Gemfile"],
        examples: &["Gemfile"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn ruby_and_gems() {
        let f = run(
            "Gemfile",
            "source \"https://rubygems.org\"\nruby \"~> 3.1\"\ngem \"rails\", \"~> 7.0.4\"\n",
        );
        let got: Vec<_> = f
            .iter()
            .map(|f| (f.name.as_str(), f.version.as_deref(), f.range.start.line))
            .collect();
        assert_eq!(got, [("ruby", Some("3.1"), 1), ("rails", Some("7.0.4"), 2)]);
        assert_eq!(f[0].product.as_deref(), Some("ruby"));
        assert!(f[1].optional && !f[0].optional);
        assert_eq!(f[0].context, "Gemfile ruby ~> 3.1");
        assert_eq!(f[1].context, "Gemfile gem rails ~> 7.0.4");
        assert_eq!(f[1].raw_version, "~> 7.0.4");
    }

    #[test]
    fn multiple_constraints_span_and_join() {
        let f = run("Gemfile", "gem 'x', '>= 1.2', '< 2' # why\n");
        assert_eq!(f[0].raw_version, ">= 1.2, < 2");
        assert_eq!(f[0].version.as_deref(), Some("1.2"));
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (10, 23));
    }

    #[test]
    fn non_constraint_strings_and_other_lines_are_ignored() {
        let t = "gem 'rails', git: 'https://x'\ngem 'a', require: false\nrubygems 'x'\nruby_version '3'\nruby File.read('.ruby-version')\n";
        assert!(run("Gemfile", t).is_empty());
    }

    #[test]
    fn paren_form_and_ruby_word_boundary() {
        let f = run("Gemfile", "gem('rack', '2.2.8')\nruby('3.2.2')\n");
        assert_eq!(f.len(), 2);
        assert_eq!(f[0].version.as_deref(), Some("2.2.8"));
        assert_eq!(f[1].version.as_deref(), Some("3.2.2"));
    }

    #[test]
    fn crlf_tabs_non_ascii() {
        let t = "# é😀\r\n\tgem 'rails', '~> 7'\r\n";
        let f = run("Gemfile", t);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (1, 15, 19)
        );
    }

    #[test]
    fn crlf_blocks_comment_stripping_like_ts() {
        // JS `.` does not match `\r`, so `\s#.*$` fails on a CRLF line and the comment's strings stay.
        let f = run("Gemfile", "gem 'a', '1.0' # '2.0'\r\n");
        assert_eq!(f[0].raw_version, "1.0, 2.0");
    }
}
