//! Port of `detectors/maven.ts`: `pom.xml` Java version properties and the Spring Boot parent.
//!
//! Malformed XML is an error (`Invalid XML: ...`), like the TS detector throwing (the engine
//! reports a ScanError and no findings).

use regex::Regex;

use super::types::{DetectContext, DetectError, DetectResult, Detector, Finding, SourceFile};
use super::util::java_version::{blank_delimited, java_finding};
use super::util::line_index::LineIndex;
use super::util::{re, xml, FnDetector};
use crate::types::{Ecosystem, Source};

const JAVA_PROPS: [&str; 3] = [
    "java.version",
    "maven.compiler.release",
    "maven.compiler.source",
];

fn prop_re(i: usize) -> &'static Regex {
    match i {
        0 => re!(r"<java\.version>\s*([^<\s]+)\s*</java\.version>"),
        1 => re!(r"<maven\.compiler\.release>\s*([^<\s]+)\s*</maven\.compiler\.release>"),
        _ => re!(r"<maven\.compiler\.source>\s*([^<\s]+)\s*</maven\.compiler\.source>"),
    }
}

fn tag_re(name: &str) -> Regex {
    super::util::js_re(&format!(r"<{name}>\s*([^<\s]+)\s*</{name}>"))
}

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    xml::validate(&file.text).map_err(|m| DetectError {
        message: format!("Invalid XML: {m}"),
    })?;
    let text = blank_delimited(&file.text, "<!--", "-->");
    let ix = LineIndex::new(&file.text);
    let mut out: Vec<Finding> = Vec::new();
    if let Some(open) = text.find("<parent>") {
        let body_start = open + "<parent>".len();
        if let Some(len) = text[body_start..].find("</parent>") {
            let body = &text[body_start..body_start + len];
            let first = |name: &str| {
                tag_re(name).captures(body).map(|m| {
                    let whole = m.get(0).map_or(0, |w| w.start());
                    let g1 = m.get(1).map_or("", |g| g.as_str());
                    // TS: `v.index + v[0].indexOf(v[1])`.
                    let rel = body[whole..].find(g1).map_or(0, |i| whole + i);
                    (g1.to_string(), rel)
                })
            };
            let g = first("groupId");
            let a = first("artifactId");
            let v = first("version");
            if let (Some((g, _)), Some((a, _)), Some((v, vrel))) = (g, a, v) {
                if g == "org.springframework.boot" && v.starts_with(|c: char| c.is_ascii_digit()) {
                    let start = body_start + vrel;
                    let mut f = Finding::new(
                        "maven",
                        Ecosystem::Maven,
                        format!("{g}/{a}"),
                        v.as_str(),
                        Source::Lock,
                        &file.path,
                        ix.range(start, start + v.len()),
                        format!("pom.xml parent {g}:{a}:{v}"),
                    );
                    f.version = Some(v);
                    out.push(f);
                }
            }
        }
    }
    let mut props: Vec<Finding> = Vec::new();
    for (i, p) in JAVA_PROPS.iter().enumerate() {
        for m in prop_re(i).captures_iter(&text) {
            let (Some(whole), Some(g1)) = (m.get(0), m.get(1)) else {
                continue;
            };
            let start = whole.start() + whole.as_str().find(g1.as_str()).unwrap_or(0);
            props.push(java_finding(
                "maven",
                file,
                &ix,
                g1.as_str(),
                start,
                format!("pom.xml {p} {}", g1.as_str()),
            ));
        }
    }
    props.sort_by_key(|f| (f.range.start.line, f.range.start.character));
    out.extend(props);
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "maven",
        globs: &["**/pom.xml"],
        examples: &["pom.xml"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn pom_java_properties_and_spring_boot_parent() {
        let pom = "<project>\n<parent>\n<groupId>org.springframework.boot</groupId>\n<artifactId>spring-boot-starter-parent</artifactId>\n<version>2.7.18</version>\n</parent>\n<properties>\n<java.version>11</java.version>\n</properties>\n</project>";
        let f = run("pom.xml", pom);
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.name.as_str(),
                    f.version.as_deref().unwrap(),
                    f.range.start.line
                ))
                .collect::<Vec<_>>(),
            [
                (
                    "org.springframework.boot/spring-boot-starter-parent",
                    "2.7.18",
                    4
                ),
                ("java", "11", 7)
            ]
        );
        assert_eq!(f[0].source, crate::types::Source::Lock);
        assert_eq!(f[0].ecosystem, crate::types::Ecosystem::Maven);
        assert_eq!(f[0].product, None);
        assert_eq!(
            f[0].context,
            "pom.xml parent org.springframework.boot:spring-boot-starter-parent:2.7.18"
        );
        assert_eq!(f[1].source, crate::types::Source::Range);
        assert_eq!(f[1].product.as_deref(), Some("eclipse-temurin"));
        assert_eq!(f[1].context, "pom.xml java.version 11");
    }

    #[test]
    fn compiler_properties() {
        for (prop, want) in [
            ("<maven.compiler.release>17</maven.compiler.release>", "17"),
            ("<maven.compiler.source>1.8</maven.compiler.source>", "8"),
        ] {
            let f = run(
                "pom.xml",
                &format!("<project><properties>{prop}</properties></project>"),
            );
            assert_eq!(f[0].version.as_deref(), Some(want));
        }
    }

    #[test]
    fn malformed_pom_is_an_invalid_xml_error() {
        let e = try_run("pom.xml", "<project><properties></project>").unwrap_err();
        assert!(e.message.starts_with("Invalid XML"), "{}", e.message);
        assert!(try_run("pom.xml", "").is_err());
        assert!(try_run("pom.xml", "<project><a>").is_err());
        assert!(try_run("pom.xml", "\u{0}<<<>>>&").is_err());
    }

    #[test]
    fn commented_out_properties_and_unresolved_values() {
        let t = "<project><!-- <java.version>8</java.version> --><properties><java.version>${jdk}</java.version></properties></project>";
        let f = run("pom.xml", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].raw_version, "${jdk}");
        assert_eq!(f[0].version, None);
    }

    #[test]
    fn parent_must_be_spring_boot_with_numeric_version() {
        let t = "<project><parent><groupId>x</groupId><artifactId>y</artifactId><version>1.0</version></parent></project>";
        assert!(run("pom.xml", t).is_empty());
        let t = "<project><parent><groupId>org.springframework.boot</groupId><artifactId>y</artifactId><version>${v}</version></parent></project>";
        assert!(run("pom.xml", t).is_empty());
    }

    #[test]
    fn positions_with_non_ascii_crlf_bom_and_tabs() {
        // "é😀" = 1 + 2 UTF-16 units before the tag; tab indent; CRLF; BOM.
        let t = "\u{feff}<project>\r\n\t<!-- é😀 --><properties><java.version> 17 </java.version></properties>\r\n</project>";
        let f = run("pom.xml", t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].version.as_deref(), Some("17"));
        let r = f[0].range;
        assert_eq!(r.start.line, 1);
        // tab(1) + "<!-- é😀 -->"(12 utf16) + "<properties>"(12) + "<java.version>"(14) + " "(1)
        assert_eq!((r.start.character, r.end.character), (40, 42));
    }

    #[test]
    fn tag_name_inside_value_quirk_matches_ts_indexof() {
        // TS locates the capture with `m[0].indexOf(m[1])`, which finds "java" inside the tag name.
        let f = run(
            "pom.xml",
            "<project><java.version>java</java.version></project>",
        );
        assert_eq!(f[0].range.start.character, 10);
    }
}
