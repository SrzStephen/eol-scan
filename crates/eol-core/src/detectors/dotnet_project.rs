//! Port of `detectors/dotnet-project.ts`: `TargetFramework(s)` in project files.
//!
//! Malformed XML is an error (`Invalid XML: ...`), like the TS detector throwing.

use super::types::{DetectContext, DetectError, DetectResult, Detector, Finding, SourceFile};
use super::util::java_version::blank_delimited;
use super::util::line_index::LineIndex;
use super::util::{js_trim, re, xml, FnDetector};
use crate::types::{Ecosystem, Source};

/// (product, version) for a target framework moniker; `None` for netstandard, older frameworks
/// and property references.
fn map_tfm(tfm: &str) -> Option<(&'static str, String)> {
    if let Some(m) = re!(r"^net(\d+)\.(\d+)(?:-.*)?$").captures(tfm) {
        return Some(("dotnet", format!("{}.{}", &m[1], &m[2])));
    }
    if let Some(m) = re!(r"^netcoreapp(\d+)\.(\d+)$").captures(tfm) {
        return Some(("dotnet", format!("{}.{}", &m[1], &m[2])));
    }
    if let Some(m) = re!(r"^net(4\d{1,2})$").captures(tfm) {
        let rest: Vec<String> = m[1][1..].chars().map(|c| c.to_string()).collect();
        return Some(("dotnetfx", format!("4.{}", rest.join("."))));
    }
    None
}

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    xml::validate(&file.text).map_err(|m| DetectError {
        message: format!("Invalid XML: {m}"),
    })?;
    let text = blank_delimited(&file.text, "<!--", "-->");
    let ix = LineIndex::new(&file.text);
    let mut out = Vec::new();
    // `<(TargetFrameworks?)>([^<]*)</\1>`: the closing tag must repeat the opening one.
    for el in re!(r"<(TargetFrameworks?)>([^<]*)</(TargetFrameworks?)>").captures_iter(&text) {
        let (Some(whole), Some(tag), Some(body), Some(close)) =
            (el.get(0), el.get(1), el.get(2), el.get(3))
        else {
            continue;
        };
        if tag.as_str() != close.as_str() {
            continue;
        }
        let base = whole.start() + tag.as_str().len() + 2;
        let mut off = 0;
        for part in body.as_str().split(';') {
            let tfm = js_trim(part);
            let mapped = if tfm.is_empty() { None } else { map_tfm(tfm) };
            if let Some((product, version)) = mapped {
                let start = base + off + part.find(tfm).unwrap_or(0);
                let mut f = Finding::new(
                    "dotnet-project",
                    Ecosystem::Runtime,
                    product,
                    tfm,
                    Source::Range,
                    &file.path,
                    ix.range(start, start + tfm.len()),
                    format!("{} {} {tfm}", file.path, tag.as_str()),
                );
                f.product = Some(product.to_string());
                f.version = Some(version);
                out.push(f);
            }
            off += part.len() + 1;
        }
    }
    Ok(out)
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "dotnet-project",
        globs: &[
            "**/*.csproj",
            "**/*.fsproj",
            "**/*.vbproj",
            "**/Directory.Build.props",
        ],
        examples: &[
            "App.csproj",
            "App.fsproj",
            "App.vbproj",
            "Directory.Build.props",
        ],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    fn proj(inner: &str) -> String {
        format!("<Project><PropertyGroup>{inner}</PropertyGroup></Project>")
    }

    #[test]
    fn target_framework_and_frameworks() {
        let f = run(
            "api/api.csproj",
            "<Project>\n  <PropertyGroup>\n    <TargetFramework>net6.0</TargetFramework>\n  </PropertyGroup>\n</Project>",
        );
        assert_eq!(
            f.iter()
                .map(|f| (
                    f.product.as_deref().unwrap(),
                    f.version.as_deref().unwrap(),
                    f.range.start.line,
                    f.range.start.character
                ))
                .collect::<Vec<_>>(),
            [("dotnet", "6.0", 2, 21)]
        );
        assert_eq!(f[0].context, "api/api.csproj TargetFramework net6.0");
        assert_eq!(f[0].source, crate::types::Source::Range);
        assert_eq!(f[0].name, "dotnet");
        let f = run(
            "x.csproj",
            &proj("<TargetFrameworks>net8.0;net6.0-windows;netstandard2.0</TargetFrameworks>"),
        );
        assert_eq!(
            f.iter()
                .map(|f| f.version.as_deref().unwrap())
                .collect::<Vec<_>>(),
            ["8.0", "6.0"]
        );
        assert_eq!(f[1].raw_version, "net6.0-windows");
        // <Project><PropertyGroup><TargetFrameworks> is 42 chars; "net8.0;" follows.
        assert_eq!(f[1].range.start.character, 42 + 7);
    }

    #[test]
    fn netstandard_skipped_netcoreapp_and_net4x() {
        assert!(run(
            "x.csproj",
            &proj("<TargetFramework>netstandard2.0</TargetFramework>")
        )
        .is_empty());
        let f = run(
            "x.fsproj",
            &proj("<TargetFramework>netcoreapp3.1</TargetFramework>"),
        );
        assert_eq!(
            (f[0].product.as_deref(), f[0].version.as_deref()),
            (Some("dotnet"), Some("3.1"))
        );
        let f = run(
            "x.csproj",
            &proj("<TargetFramework>net48</TargetFramework>"),
        );
        assert_eq!(
            (f[0].product.as_deref(), f[0].version.as_deref()),
            (Some("dotnetfx"), Some("4.8"))
        );
        let f = run(
            "x.vbproj",
            &proj("<TargetFramework>net472</TargetFramework>"),
        );
        assert_eq!(f[0].version.as_deref(), Some("4.7.2"));
        assert!(run(
            "x.csproj",
            &proj("<TargetFramework>$(Tfm)</TargetFramework>")
        )
        .is_empty());
    }

    #[test]
    fn directory_build_props_is_scanned() {
        let f = run(
            "Directory.Build.props",
            &proj("<TargetFramework>net8.0</TargetFramework>"),
        );
        assert_eq!(f[0].version.as_deref(), Some("8.0"));
    }

    #[test]
    fn mismatched_close_tag_and_comments() {
        // Valid XML would not have this, so only the regex pairing is exercised via a comment.
        let t = proj("<!-- <TargetFramework>net5.0</TargetFramework> --><TargetFramework>net7.0</TargetFramework>");
        let f = run("x.csproj", &t);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].version.as_deref(), Some("7.0"));
    }

    #[test]
    fn malformed_xml_is_an_invalid_xml_error() {
        let e = try_run("x.csproj", "<Project><PropertyGroup></Project>").unwrap_err();
        assert!(e.message.starts_with("Invalid XML"), "{}", e.message);
        assert!(try_run("x.csproj", "").is_err());
        assert!(try_run("x.csproj", "<<<&&&").is_err());
    }

    #[test]
    fn positions_with_non_ascii_crlf_bom_and_tabs() {
        let t = "\u{feff}<Project>\r\n\t<PropertyGroup><!-- é😀 --><TargetFrameworks> net8.0 ; net6.0 </TargetFrameworks>\r\n\t</PropertyGroup>\r\n</Project>";
        let f = run("x.csproj", t);
        assert_eq!(f.len(), 2);
        // tab(1) + "<PropertyGroup>"(15) + "<!-- é😀 -->"(12) + "<TargetFrameworks>"(18) + " "
        assert_eq!(
            (
                f[0].range.start.line,
                f[0].range.start.character,
                f[0].range.end.character
            ),
            (1, 47, 53)
        );
        // after "net8.0 ; " the second token begins
        assert_eq!(f[1].range.start.character, 47 + 6 + 3);
    }
}
