//! Port of `detectors/dockerfile.ts`.

use std::collections::{HashMap, HashSet};

use super::image_ref::{image_findings, At};
use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::{base_name, js_trim, re, unquote};
use crate::position::range_at;
use crate::types::{Ecosystem, Source};

/// A logical line: backslash continuations joined, comment lines dropped. `offs[i]` is the
/// (line, byte-in-line) of byte `i` of `text` (a joined continuation maps to the byte after the body).
struct Logical {
    text: String,
    offs: Vec<(u32, usize)>,
}

fn logical_lines(text: &str) -> Vec<Logical> {
    let mut out = Vec::new();
    let mut cur = Logical {
        text: String::new(),
        offs: Vec::new(),
    };
    for (n, raw) in text.split('\n').enumerate() {
        let n = n as u32;
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if re!(r"^\s*#").is_match(line) {
            continue;
        }
        let cont = re!(r"\\\s*$").find(line);
        let body = cont.map_or(line, |m| &line[..m.start()]);
        cur.text.push_str(body);
        cur.offs.extend((0..body.len()).map(|i| (n, i)));
        if cont.is_some() {
            cur.text.push(' ');
            cur.offs.push((n, body.len()));
            continue;
        }
        let done = std::mem::replace(
            &mut cur,
            Logical {
                text: String::new(),
                offs: Vec::new(),
            },
        );
        if !js_trim(&done.text).is_empty() {
            out.push(done);
        }
    }
    if !js_trim(&cur.text).is_empty() {
        out.push(cur);
    }
    out
}

fn substitute(reference: &str, args: &HashMap<String, String>) -> String {
    re!(r"\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)")
        .replace_all(reference, |c: &regex::Captures<'_>| {
            let key = c.get(1).or_else(|| c.get(3)).map_or("", |m| m.as_str());
            match args.get(key) {
                Some(v) => v.clone(),
                None => c
                    .get(2)
                    .map_or_else(|| c[0].to_string(), |d| d.as_str().to_string()),
            }
        })
        .into_owned()
}

struct Dockerfile;

impl Detector for Dockerfile {
    fn id(&self) -> &str {
        "dockerfile"
    }
    fn globs(&self) -> &[&str] {
        &[
            "**/Dockerfile",
            "**/Dockerfile.*",
            "**/*.Dockerfile",
            "**/Containerfile",
            "**/Containerfile.*",
        ]
    }
    fn examples(&self) -> &[&str] {
        &[
            "Dockerfile",
            "Dockerfile.prod",
            "api.Dockerfile",
            "Containerfile",
            "Containerfile.dev",
        ]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let mut args: HashMap<String, String> = HashMap::new();
        let mut stages: HashSet<String> = HashSet::new();
        let mut out = Vec::new();
        let base = base_name(&file.path);
        for l in logical_lines(&file.text) {
            if let Some(arg) = re!(r"^\s*[Aa][Rr][Gg]\s+(\w+)(?:=(.*))?$").captures(&l.text) {
                if let Some(v) = arg.get(2) {
                    args.insert(arg[1].to_string(), unquote(js_trim(v.as_str())).to_string());
                }
                continue;
            }
            if !re!(r"^\s*[Ff][Rr][Oo][Mm]\s").is_match(&l.text) {
                continue;
            }
            let toks: Vec<(&str, usize)> = re!(r"\S+")
                .find_iter(&l.text)
                .map(|m| (m.as_str(), m.start()))
                .collect();
            let rest: Vec<(&str, usize)> = toks
                .iter()
                .skip(1)
                .filter(|(t, _)| !t.starts_with("--"))
                .copied()
                .collect();
            let Some(&(ref_tok, ref_start)) = rest.first() else {
                continue;
            };
            let is_stage = stages.contains(&ref_tok.to_lowercase());
            if let (Some((kw, _)), Some((name, _))) = (rest.get(1), rest.get(2)) {
                if kw.to_lowercase() == "as" {
                    stages.insert(name.to_lowercase());
                }
            }
            if is_stage {
                continue;
            }
            let resolved = substitute(ref_tok, &args);
            let (line, col) = l.offs[ref_start];
            let end = l.offs[ref_start + ref_tok.len() - 1].1 + 1;
            let range = range_at(&file.text, line, col, end.saturating_sub(col));
            let prefix = format!("{base} FROM");
            let at = At {
                file: &file.path,
                range,
            };
            let found = image_findings(&resolved, &at, &prefix, "dockerfile");
            if !found.is_empty() {
                out.extend(found);
                continue;
            }
            if resolved == "scratch" || !resolved.contains('$') {
                continue;
            }
            // Unresolved variable: keep the image name when it is literal, with no version.
            let image = resolved.split([':', '@']).next().unwrap_or("");
            if !image.is_empty() && !image.contains('$') {
                out.push(Finding::new(
                    "dockerfile",
                    Ecosystem::Docker,
                    image,
                    resolved.get(image.len() + 1..).unwrap_or(""),
                    Source::Image,
                    &file.path,
                    range,
                    format!("{prefix} {resolved}"),
                ));
            }
        }
        Ok(out)
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(Dockerfile)]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::detectors::{all_detectors, matches_path};

    #[test]
    fn multi_stage_stage_names_scratch_and_platform() {
        let text = "ARG NODE=18\nFROM --platform=$BUILDPLATFORM node:${NODE} AS deps\nFROM deps AS build\nFROM scratch\nFROM python:3.8-slim AS final\n";
        let got: Vec<_> = run("Dockerfile", text)
            .iter()
            .map(|f| {
                (
                    f.name.clone(),
                    f.version.clone().unwrap(),
                    f.range.start.line,
                    f.context.clone(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                (
                    "node".into(),
                    "18".into(),
                    1,
                    "Dockerfile FROM node:18".into()
                ),
                (
                    "python".into(),
                    "3.8".into(),
                    4,
                    "Dockerfile FROM python:3.8-slim".into()
                ),
            ]
        );
    }

    #[test]
    fn range_covers_the_image_reference_only() {
        let r = run("Dockerfile", "FROM  python:3.8\n")[0].range;
        assert_eq!((r.start.character, r.end.character), (6, 16));
        assert_eq!((r.start.line, r.end.line), (0, 0));
    }

    #[test]
    fn line_continuations_and_lowercase_from() {
        let f = run("Dockerfile", "from \\\n  node:16\n");
        assert_eq!(f[0].version.as_deref(), Some("16"));
        assert_eq!(f[0].range.start.line, 1);
        assert_eq!(f[0].range.start.character, 2);
        assert_eq!(f[0].range.end.character, 9);
    }

    #[test]
    fn arg_without_default_leaves_image_unrecognised() {
        let f = run("Dockerfile", "ARG V\nFROM node:${V}\n");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "node");
        assert_eq!(f[0].version, None);
        assert_eq!(f[0].raw_version, "${V}");
        assert_eq!(f[0].context, "Dockerfile FROM node:${V}");
        assert_eq!(f[0].ecosystem, crate::types::Ecosystem::Docker);
        assert!(!f[0].optional);
    }

    #[test]
    fn arg_forms_and_default_syntax() {
        let text = "ARG A=\"3.9\"\nARG B='x'\narg C = 1\nFROM python:${A}\nFROM node:${NOPE:-20}\nFROM node:$A-slim\nFROM $B\nFROM ${X}:1\n";
        let got: Vec<_> = run("Dockerfile", text)
            .iter()
            .map(|f| (f.name.clone(), f.version.clone(), f.range.start.line))
            .collect();
        assert_eq!(
            got,
            [
                ("python".into(), Some("3.9".into()), 3),
                ("node".into(), Some("20".into()), 4),
                ("node".into(), Some("3.9".into()), 5),
                ("x".into(), Some("latest".into()), 6),
            ]
        );
    }

    #[test]
    fn dockerfile_and_containerfile_globs() {
        let all = all_detectors();
        let d = all.iter().find(|x| x.id() == "dockerfile").unwrap();
        for p in [
            "Dockerfile",
            "a/b/Dockerfile",
            "Dockerfile.prod",
            "api.Dockerfile",
            "Containerfile",
            "Containerfile.dev",
        ] {
            assert!(matches_path(d.as_ref(), p), "{p}");
        }
        for p in ["README.md", "src/index.ts", "image.png"] {
            assert!(!matches_path(d.as_ref(), p), "{p}");
        }
    }

    #[test]
    fn crlf_and_non_ascii_comment_before_from() {
        let text = "# bäse é😀 image\r\nFROM  python:3.8 AS x\r\nFROM x\r\n";
        let f = run("Dockerfile", text);
        assert_eq!(f.len(), 1);
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (1, 6, 1, 16)
        );
    }

    #[test]
    fn non_ascii_before_the_reference_on_the_same_line_counts_utf16() {
        // `--platform=é😀` is 14 UTF-16 units wide (😀 is two) + a space.
        let f = run("Dockerfile", "FROM --platform=é😀 python:3.8\n");
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (20, 30));
        let f = run("Dockerfile", "\u{FEFF}FROM node:18\n");
        assert_eq!(f[0].range.start.character, 6);
    }

    #[test]
    fn continuation_with_non_ascii_and_crlf() {
        let f = run("Dockerfile", "# é\r\nFROM \\\r\n  nöde:16\r\n");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "nöde");
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (2, 2, 2, 9)
        );
    }

    #[test]
    fn base_image_with_codename_derives_os() {
        let f = run("sub/Dockerfile.prod", "FROM node:20-bookworm-slim\n");
        let names: Vec<_> = f
            .iter()
            .map(|x| (x.name.as_str(), x.version.as_deref().unwrap()))
            .collect();
        assert_eq!(names, [("node", "20"), ("debian", "bookworm")]);
        assert_eq!(f[0].context, "Dockerfile.prod FROM node:20-bookworm-slim");
    }

    #[test]
    fn malformed_inputs_never_panic() {
        for t in [
            "",
            "FROM",
            "FROM \\",
            "\\",
            "FROM \\\n",
            "ARG",
            "ARG =",
            "FROM $",
            "FROM :",
            "\u{0}",
            "é",
        ] {
            let _ = run("Dockerfile", t);
        }
    }
}
