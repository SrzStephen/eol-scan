//! Port of `detectors/ruby-lockfile.ts`: `Gemfile.lock` specs and `RUBY VERSION`.

use super::types::{Anchor, DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::line_index::LineIndex;
use super::util::manifest_anchor::{ManifestAnchors, ManifestKind};
use super::util::{dir_of, is_js_ws, join_path, js_trim, re, FnDetector};
use crate::types::{Ecosystem, Source};

fn detect(file: &SourceFile, ctx: &dyn DetectContext) -> DetectResult {
    let manifest = join_path(dir_of(&file.path), "Gemfile");
    let ruby_version = re!(r"^\s+ruby (\d+\.\d+\.\d+)");
    let specs = re!(r"^ {2}specs:\s*$");
    let spec = re!(r"^ {4}(\S+) \((\d[^)\s]*)\)\s*$");
    let ix = LineIndex::new(&file.text);
    let mut anchors = ManifestAnchors::new(ctx);
    let mut out = Vec::new();
    let mut in_specs = false;
    for i in 0..ix.line_count() {
        let l = ix.line(i).unwrap_or("");
        if l.chars().next().is_some_and(|c| !is_js_ws(c)) {
            in_specs = false;
            if js_trim(l) == "RUBY VERSION" {
                let next = ix.line(i + 1).unwrap_or("");
                if let Some(v) = ruby_version.captures(next).and_then(|m| m.get(1)) {
                    if let Some(range) = ix.find_on_line(i + 1, v.as_str(), 0) {
                        let mut f = Finding::new(
                            "gemfile-lock",
                            Ecosystem::Runtime,
                            "ruby",
                            v.as_str(),
                            Source::Lock,
                            &file.path,
                            range,
                            format!("Gemfile.lock RUBY VERSION {}", v.as_str()),
                        );
                        f.product = Some("ruby".into());
                        f.version = Some(v.as_str().to_string());
                        out.push(f);
                    }
                }
            }
            continue;
        }
        if specs.is_match(l) {
            in_specs = true;
            continue;
        }
        if !in_specs {
            continue;
        }
        let Some(m) = spec.captures(l) else { continue };
        let (Some(name), Some(raw)) = (m.get(1), m.get(2)) else {
            continue;
        };
        let version = raw.as_str().split('-').next().unwrap_or("");
        let Some(range) = ix.find_on_line(i, version, 4 + name.as_str().len()) else {
            continue;
        };
        let mut f = Finding::new(
            "gemfile-lock",
            Ecosystem::Gem,
            name.as_str(),
            raw.as_str(),
            Source::Lock,
            &file.path,
            range,
            format!("Gemfile.lock {} {}", name.as_str(), raw.as_str()),
        );
        f.version = Some(version.to_string());
        f.optional = true;
        f.anchor = anchors
            .anchor(&manifest, name.as_str(), ManifestKind::Gemfile)
            .map(|range| Anchor {
                file: manifest.clone(),
                range,
            });
        out.push(f);
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "gemfile-lock",
        globs: &["**/Gemfile.lock"],
        examples: &["Gemfile.lock"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn specs_and_ruby_version() {
        let t = "GEM\n  specs:\n    rails (7.0.8)\n    rack (2.2.8)\n\nRUBY VERSION\n   ruby 3.1.4p223\n";
        let f = run("Gemfile.lock", t);
        assert_eq!(
            f.iter()
                .map(|f| (f.name.as_str(), f.version.as_deref().unwrap(), f.optional))
                .collect::<Vec<_>>(),
            [
                ("rails", "7.0.8", true),
                ("rack", "2.2.8", true),
                ("ruby", "3.1.4", false)
            ]
        );
        assert_eq!(f[0].context, "Gemfile.lock rails 7.0.8");
        assert_eq!(f[0].raw_version, "7.0.8");
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 11, 16)
        );
        assert_eq!(f[2].product.as_deref(), Some("ruby"));
        assert_eq!(f[2].context, "Gemfile.lock RUBY VERSION 3.1.4");
        assert_eq!(f[2].raw_version, "3.1.4");
        let r = f[2].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (6, 8, 13)
        );
    }

    #[test]
    fn platform_suffix_is_dropped_from_the_version_only() {
        let f = run(
            "Gemfile.lock",
            "GEM\n  specs:\n    nokogiri (1.16.2-x86_64-linux)\n",
        );
        assert_eq!(f[0].raw_version, "1.16.2-x86_64-linux");
        assert_eq!(f[0].version.as_deref(), Some("1.16.2"));
        assert_eq!(f[0].range.end.character, 4 + 8 + 2 + 6);
    }

    #[test]
    fn nested_dependency_lines_and_other_sections_are_ignored() {
        let t = "GEM\n  specs:\n    rails (7.0.8)\n      rack (>= 2.2)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  rails (~> 7.0)\n    other (1.0)\n";
        let names: Vec<_> = run("Gemfile.lock", t).into_iter().map(|f| f.name).collect();
        assert_eq!(names, ["rails"]);
        assert!(run("Gemfile.lock", "").is_empty());
        assert!(run("Gemfile.lock", "RUBY VERSION\n").is_empty());
    }

    #[test]
    fn anchors_to_the_gemfile_line_when_present() {
        let lock = "GEM\n  specs:\n    rails (7.0.8)\n";
        let f = run_with(
            "Gemfile.lock",
            lock,
            &files(&[(
                "Gemfile",
                "source \"https://rubygems.org\"\ngem \"rails\", \"~> 7.0\"\n",
            )]),
        );
        let a = f[0].anchor.as_ref().unwrap();
        assert_eq!(a.file, "Gemfile");
        assert_eq!(a.range.start.line, 1);
        assert_eq!((a.range.start.character, a.range.end.character), (5, 10));
        assert!(run("Gemfile.lock", lock)[0].anchor.is_none());
        let f = run_with(
            "app/Gemfile.lock",
            lock,
            &files(&[("app/Gemfile", "gem 'rails'\r\n")]),
        );
        assert_eq!(f[0].anchor.as_ref().unwrap().file, "app/Gemfile");
    }

    #[test]
    fn crlf_and_non_ascii() {
        let t = "# é😀\r\nGEM\r\n  specs:\r\n    rails (7.0.8)\r\n";
        let f = run("Gemfile.lock", t);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (3, 11, 16)
        );
        // a name with non-ASCII characters: columns count UTF-16 units
        let f = run("Gemfile.lock", "GEM\n  specs:\n    é😀 (1.0.0)\n");
        assert_eq!(f[0].range.start.character, 4 + 3 + 2);
    }
}
