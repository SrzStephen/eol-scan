//! Port of `detectors/gradle.ts`: Java toolchain, `sourceCompatibility` and the Spring Boot plugin.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::java_version::{blank_delimited, blank_to_eol, java_finding};
use super::util::line_index::LineIndex;
use super::util::{re, FnDetector};
use crate::types::{Ecosystem, Source};

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let text = blank_to_eol(&blank_delimited(&file.text, "/*", "*/"), "//");
    let ix = LineIndex::new(&file.text);
    let p = &file.path;
    let mut out = Vec::new();
    for m in re!(r"JavaLanguageVersion\.of\(\s*(\d+)\s*\)").captures_iter(&text) {
        let (Some(whole), Some(g1)) = (m.get(0), m.get(1)) else {
            continue;
        };
        let start = whole.start() + whole.as_str().find(g1.as_str()).unwrap_or(0);
        out.push(java_finding(
            "gradle",
            file,
            &ix,
            g1.as_str(),
            start,
            format!("{p} java toolchain {}", g1.as_str()),
        ));
    }
    let source_compat = re!(
        r#"(?-u:\b)sourceCompatibility(?-u:\b)\s*=?\s*(?:JavaVersion\.VERSION_(\d+(?:_\d+)?)|['"](\d+(?:\.\d+)?)['"]|(\d+(?:\.\d+)?))"#
    );
    for m in source_compat.captures_iter(&text) {
        let (Some(whole), Some(raw)) = (m.get(0), m.get(1).or(m.get(2)).or(m.get(3))) else {
            continue;
        };
        let start = whole.start() + whole.as_str().rfind(raw.as_str()).unwrap_or(0);
        out.push(java_finding(
            "gradle",
            file,
            &ix,
            raw.as_str(),
            start,
            format!("{p} sourceCompatibility {}", raw.as_str()),
        ));
    }
    let boot = re!(
        r#"(?-u:\b)id\s*\(?\s*["']org\.springframework\.boot["']\s*\)?\s*version\s*\(?\s*["']([^"']+)["']"#
    );
    for m in boot.captures_iter(&text) {
        let (Some(whole), Some(v)) = (m.get(0), m.get(1)) else {
            continue;
        };
        let start = whole.start() + whole.as_str().rfind(v.as_str()).unwrap_or(0);
        let mut f = Finding::new(
            "gradle",
            Ecosystem::Maven,
            "org.springframework.boot/spring-boot",
            v.as_str(),
            Source::Lock,
            p,
            ix.range(start, start + v.as_str().len()),
            format!("{p} plugin org.springframework.boot {}", v.as_str()),
        );
        f.version = Some(v.as_str().to_string());
        out.push(f);
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "gradle",
        globs: &["**/build.gradle", "**/build.gradle.kts"],
        examples: &["build.gradle", "build.gradle.kts"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn toolchain_source_compatibility_and_boot_plugin() {
        let f = run(
            "build.gradle.kts",
            "java {\n  toolchain {\n    languageVersion.set(JavaLanguageVersion.of(17))\n  }\n}\n",
        );
        assert_eq!(f[0].product.as_deref(), Some("eclipse-temurin"));
        assert_eq!(f[0].version.as_deref(), Some("17"));
        assert_eq!(f[0].range.start.line, 2);
        assert_eq!(f[0].context, "build.gradle.kts java toolchain 17");
        assert_eq!(
            run("build.gradle", "sourceCompatibility = '1.8'\n")[0]
                .version
                .as_deref(),
            Some("8")
        );
        assert_eq!(
            run(
                "build.gradle",
                "java { sourceCompatibility = JavaVersion.VERSION_11 }"
            )[0]
            .version
            .as_deref(),
            Some("11")
        );
        let boot = &run(
            "build.gradle.kts",
            "plugins { id(\"org.springframework.boot\") version \"2.7.18\" }",
        )[0];
        assert_eq!(boot.name, "org.springframework.boot/spring-boot");
        assert_eq!(boot.version.as_deref(), Some("2.7.18"));
        assert_eq!(boot.source, crate::types::Source::Lock);
        assert_eq!(
            boot.context,
            "build.gradle.kts plugin org.springframework.boot 2.7.18"
        );
    }

    #[test]
    fn version_1_8_underscore_form_and_comments_are_ignored() {
        let f = run(
            "build.gradle",
            "// sourceCompatibility = 9\n/* JavaLanguageVersion.of(21) */\nsourceCompatibility = JavaVersion.VERSION_1_8\n",
        );
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].raw_version, "1_8");
        assert_eq!(f[0].version.as_deref(), Some("8"));
        assert_eq!(f[0].range.start.line, 2);
    }

    #[test]
    fn non_ascii_crlf_bom_and_tab_positions() {
        let t = "\u{feff}// é😀\r\njava {\r\n\ttoolchain { languageVersion = JavaLanguageVersion.of( 17 ) /* é */ }\r\n}";
        let f = run("build.gradle.kts", t);
        assert_eq!(f.len(), 1);
        let r = f[0].range;
        assert_eq!(r.start.line, 2);
        // "\ttoolchain { languageVersion = JavaLanguageVersion.of( " is 1+55 units.
        assert_eq!(
            r.start.character,
            1 + "toolchain { languageVersion = JavaLanguageVersion.of( ".len() as u32
        );
        assert_eq!(r.end.character - r.start.character, 2);
        let t = "/* é */ sourceCompatibility = \"11\"";
        let f = run("build.gradle", t);
        assert_eq!(f[0].range.start.character, 31);
    }

    #[test]
    fn empty_and_odd_files() {
        assert!(run("build.gradle", "").is_empty());
        assert!(run("build.gradle", "/* unterminated").is_empty());
        assert!(run("build.gradle", "\u{0}\r\r").is_empty());
    }
}
