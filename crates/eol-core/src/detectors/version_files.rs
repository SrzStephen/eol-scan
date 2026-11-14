//! Port of `detectors/version-files.ts`: `.nvmrc`, `.tool-versions`, `mise.toml`, `go.mod`, ...
//!
//! Positions: TS works on UTF-16 offsets; here each line is processed with byte offsets and
//! converted to UTF-16 columns by `range_at`, so the resulting ranges are identical.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::{alias_section, base_name, js_trim, lines, re};
use crate::position::{find_on_line_from, range_at};
use crate::types::{Ecosystem, Range, Source};

const DEFAULT_JAVA: &str = "eclipse-temurin";

fn lts(name: &str) -> Option<&'static str> {
    Some(match name {
        "argon" => "4",
        "boron" => "6",
        "carbon" => "8",
        "dubnium" => "10",
        "erbium" => "12",
        "fermium" => "14",
        "gallium" => "16",
        "hydrogen" => "18",
        "iron" => "20",
        "jod" => "22",
        "krypton" => "24",
        _ => return None,
    })
}

#[allow(clippy::too_many_arguments)]
fn make(
    d: &str,
    file: &SourceFile,
    product: Option<&str>,
    name: &str,
    raw: &str,
    version: Option<String>,
    range: Range,
    context: String,
) -> Finding {
    let mut f = Finding::new(
        d,
        Ecosystem::Runtime,
        name,
        raw,
        Source::Versionfile,
        &file.path,
        range,
        context,
    );
    match product {
        Some(p) => f.product = Some(p.to_string()),
        None => f.optional = true,
    }
    f.version = version;
    f
}

fn numeric(t: &str) -> Option<String> {
    t.starts_with(|c: char| c.is_ascii_digit())
        .then(|| t.to_string())
}

fn nvmrc_version(t: &str) -> Option<String> {
    // /^lts\/(\w+)$/i
    if let Some(head) = t.get(..4) {
        if head.eq_ignore_ascii_case("lts/") {
            let rest = &t[4..];
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return lts(&rest.to_ascii_lowercase()).map(str::to_string);
            }
        }
    }
    let v = t.strip_prefix(['v', 'V']).unwrap_or(t);
    numeric(v)
}

/// Detector for files whose first meaningful line is a single version token.
struct FirstToken {
    id: &'static str,
    globs: &'static [&'static str],
    examples: &'static [&'static str],
    product: &'static str,
    normalise: fn(&str) -> Option<String>,
}

impl Detector for FirstToken {
    fn id(&self) -> &str {
        self.id
    }
    fn globs(&self) -> &[&str] {
        self.globs
    }
    fn examples(&self) -> &[&str] {
        self.examples
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        for l in lines(&file.text) {
            let Some(m) = re!(r"^(\s*)(\S+)").captures(l.text) else {
                continue;
            };
            let tok = &m[2];
            if tok.starts_with('#') {
                continue;
            }
            let Some(version) = (self.normalise)(tok) else {
                return Ok(vec![]);
            };
            let range = range_at(&file.text, l.n, m[1].len(), tok.len());
            let ctx = format!("{} {tok}", base_name(&file.path));
            return Ok(vec![make(
                self.id,
                file,
                Some(self.product),
                self.product,
                tok,
                Some(version),
                range,
                ctx,
            )]);
        }
        Ok(vec![])
    }
}

/// asdf style `temurin-17.0.9` (vendor prefix) or sdkman style `17.0.9-tem` (vendor suffix).
fn java_product(value: &str) -> (String, String) {
    let vendors = alias_section("javaVendors");
    if let Some(m) = re!(r"^([A-Za-z]+)-(.+)$").captures(value) {
        if let Some(p) = vendors.get(&m[1].to_ascii_lowercase()) {
            return (p.clone(), m[2].to_string());
        }
    }
    if let Some(m) = re!(r"^(\d[^-]*)-(.+)$").captures(value) {
        let p = vendors
            .get(&m[2].to_lowercase())
            .map_or(DEFAULT_JAVA, String::as_str);
        return (p.to_string(), m[1].to_string());
    }
    (DEFAULT_JAVA.to_string(), value.to_string())
}

fn tool_finding(
    id: &str,
    file: &SourceFile,
    tool: &str,
    value: &str,
    range: Range,
    context: String,
) -> Finding {
    let lower = tool.to_lowercase();
    let mut product = alias_section("runtime").get(&lower).cloned();
    let mut version = value.to_string();
    if lower == "java" {
        let (p, v) = java_product(value);
        product = Some(p);
        version = v;
    } else if product.as_deref() == Some("nodejs") {
        version = value.strip_prefix(['v', 'V']).unwrap_or(value).to_string();
    }
    let name = product.clone().unwrap_or_else(|| tool.to_string());
    make(
        id,
        file,
        product.as_deref(),
        &name,
        value,
        Some(version),
        range,
        context,
    )
}

struct ToolVersions;

impl Detector for ToolVersions {
    fn id(&self) -> &str {
        "tool-versions"
    }
    fn globs(&self) -> &[&str] {
        &["**/.tool-versions"]
    }
    fn examples(&self) -> &[&str] {
        &[".tool-versions"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let mut out = Vec::new();
        for l in lines(&file.text) {
            let Some(m) = re!(r"^(\s*)(\S+)\s+(\S+)").captures(l.text) else {
                continue;
            };
            if m[2].starts_with('#') {
                continue;
            }
            let value = &m[3];
            if value == "system" || value.contains(':') {
                continue;
            }
            let from = m[1].len() + m[2].len();
            let s = from + l.text[from..].find(value).unwrap_or(0);
            out.push(tool_finding(
                "tool-versions",
                file,
                &m[2],
                value,
                range_at(&file.text, l.n, s, value.len()),
                format!(".tool-versions {} {value}", &m[2]),
            ));
        }
        Ok(out)
    }
}

fn toml_tools(text: &str) -> toml::Table {
    match text.parse::<toml::Table>() {
        Ok(mut t) => match t.remove("tools") {
            Some(toml::Value::Table(tools)) => tools,
            _ => toml::Table::new(),
        },
        Err(_) => toml::Table::new(),
    }
}

/// The version string of a mise tool entry: a string, the first element of an array, or `.version`
/// of a table.
fn mise_version(tools: &toml::Table, tool: &str) -> Option<String> {
    let mut v = tools.get(tool)?;
    if let toml::Value::Array(a) = v {
        v = a.first()?;
    }
    if let toml::Value::Table(t) = v {
        v = t.get("version")?;
    }
    match v {
        toml::Value::String(s) if !s.is_empty() && s != "latest" => Some(s.clone()),
        _ => None,
    }
}

struct Mise;

impl Detector for Mise {
    fn id(&self) -> &str {
        "mise"
    }
    fn globs(&self) -> &[&str] {
        &["**/mise.toml", "**/.mise.toml"]
    }
    fn examples(&self) -> &[&str] {
        &["mise.toml", ".mise.toml"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let tools = toml_tools(&file.text);
        let all = lines(&file.text);
        let mut out = Vec::new();
        let mut in_tools = false;
        for (i, l) in all.iter().enumerate() {
            if let Some(sec) = re!(r"^\s*\[([^\]]+)\]\s*(#.*)?$").captures(l.text) {
                in_tools = js_trim(&sec[1]) == "tools";
                continue;
            }
            if !in_tools {
                continue;
            }
            let Some(km) = re!(r#"^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*="#).captures(l.text)
            else {
                continue;
            };
            let tool = km
                .get(1)
                .or_else(|| km.get(2))
                .or_else(|| km.get(3))
                .map_or("", |m| m.as_str());
            let Some(v) = mise_version(&tools, tool) else {
                continue;
            };
            let mut range = None;
            for (j, lj) in all.iter().enumerate().take((i + 10).min(all.len())).skip(i) {
                let from = if j == i {
                    l.text.find('=').unwrap_or(0)
                } else {
                    0
                };
                range = find_on_line_from(&file.text, lj.n, &v, from);
                if range.is_some() {
                    break;
                }
            }
            let Some(range) = range else { continue };
            out.push(tool_finding(
                "mise",
                file,
                tool,
                &v,
                range,
                format!("{} {tool} {v}", base_name(&file.path)),
            ));
        }
        Ok(out)
    }
}

struct Sdkmanrc;

impl Detector for Sdkmanrc {
    fn id(&self) -> &str {
        "sdkmanrc"
    }
    fn globs(&self) -> &[&str] {
        &["**/.sdkmanrc"]
    }
    fn examples(&self) -> &[&str] {
        &[".sdkmanrc"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let mut out = Vec::new();
        for l in lines(&file.text) {
            let Some(m) = re!(r"^\s*java\s*=\s*(\S+)").captures(l.text) else {
                continue;
            };
            let value = &m[1];
            let (product, version) = java_product(value);
            let eq = l.text.find('=').unwrap_or(0);
            let s = eq + l.text[eq..].find(value).unwrap_or(0);
            out.push(make(
                "sdkmanrc",
                file,
                Some(&product),
                &product,
                value,
                Some(version),
                range_at(&file.text, l.n, s, value.len()),
                format!(".sdkmanrc java {value}"),
            ));
        }
        Ok(out)
    }
}

fn is_channel(s: &str) -> bool {
    re!(r"^\d+\.\d+(\.\d+)?$").is_match(s)
}

struct RustToolchain;

impl Detector for RustToolchain {
    fn id(&self) -> &str {
        "rust-toolchain"
    }
    fn globs(&self) -> &[&str] {
        &["**/rust-toolchain", "**/rust-toolchain.toml"]
    }
    fn examples(&self) -> &[&str] {
        &["rust-toolchain", "rust-toolchain.toml"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let name = base_name(&file.path);
        let all = lines(&file.text);
        let is_toml = name.ends_with(".toml")
            || all
                .iter()
                .any(|l| re!(r"^\s*\[toolchain\]").is_match(l.text));
        if !is_toml {
            let Some(l) = all.iter().find(|x| {
                let t = js_trim(x.text);
                !t.is_empty() && !t.starts_with('#')
            }) else {
                return Ok(vec![]);
            };
            let tok = js_trim(l.text);
            if !is_channel(tok) {
                return Ok(vec![]);
            }
            let s = l.text.find(tok).unwrap_or(0);
            return Ok(vec![make(
                "rust-toolchain",
                file,
                Some("rust"),
                "rust",
                tok,
                Some(tok.to_string()),
                range_at(&file.text, l.n, s, tok.len()),
                format!("{name} {tok}"),
            )]);
        }
        let Ok(t) = file.text.parse::<toml::Table>() else {
            return Ok(vec![]);
        };
        let channel = match t.get("toolchain").and_then(|t| t.get("channel")) {
            Some(toml::Value::String(c)) if is_channel(c) => c.clone(),
            _ => return Ok(vec![]),
        };
        let Some(l) = all
            .iter()
            .find(|x| re!(r"^\s*channel\s*=").is_match(x.text))
        else {
            return Ok(vec![]);
        };
        let Some(range) = find_on_line_from(&file.text, l.n, &channel, 0) else {
            return Ok(vec![]);
        };
        Ok(vec![make(
            "rust-toolchain",
            file,
            Some("rust"),
            "rust",
            &channel,
            Some(channel.clone()),
            range,
            format!("{name} channel {channel}"),
        )])
    }
}

struct GlobalJson;

impl Detector for GlobalJson {
    fn id(&self) -> &str {
        "global-json"
    }
    fn globs(&self) -> &[&str] {
        &["**/global.json"]
    }
    fn examples(&self) -> &[&str] {
        &["global.json"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&file.text) else {
            return Ok(vec![]);
        };
        let Some(version) = json
            .get("sdk")
            .and_then(|s| s.get("version"))
            .and_then(|v| v.as_str())
        else {
            return Ok(vec![]);
        };
        if !version.starts_with(|c: char| c.is_ascii_digit()) {
            return Ok(vec![]);
        }
        let text = &file.text;
        let sdk_at = text.find("\"sdk\"").unwrap_or(0);
        let Some(key) = text[sdk_at..].find("\"version\"").map(|i| i + sdk_at) else {
            return Ok(vec![]);
        };
        let Some(at) = text[key..].find(&format!("\"{version}\"")).map(|i| i + key) else {
            return Ok(vec![]);
        };
        let (line, col) = super::util::line_col(text, at + 1);
        Ok(vec![make(
            "global-json",
            file,
            Some("dotnet"),
            "dotnet",
            version,
            Some(version.to_string()),
            range_at(text, line, col, version.len()),
            format!("global.json sdk.version {version}"),
        )])
    }
}

struct GoMod;

impl Detector for GoMod {
    fn id(&self) -> &str {
        "go-mod"
    }
    fn globs(&self) -> &[&str] {
        &["**/go.mod"]
    }
    fn examples(&self) -> &[&str] {
        &["go.mod"]
    }
    fn detect(&self, file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
        let mut out = Vec::new();
        for l in lines(&file.text) {
            // The TS lookahead `(?=\s|$)` is consumed here; the match end is not used.
            let (m, ctx) =
                if let Some(m) = re!(r"^(\s*go\s+)(\d+\.\d+(?:\.\d+)?)(?:\s|$)").captures(l.text) {
                    let c = format!("go.mod go {}", &m[2]);
                    (m, c)
                } else if let Some(m) =
                    re!(r"^(\s*toolchain\s+go)(\d+\.\d+(?:\.\d+)?)(?:\s|$)").captures(l.text)
                {
                    let c = format!("go.mod toolchain go{}", &m[2]);
                    (m, c)
                } else {
                    continue;
                };
            let v = &m[2];
            out.push(make(
                "go-mod",
                file,
                Some("go"),
                "go",
                v,
                Some(v.to_string()),
                range_at(&file.text, l.n, m[1].len(), v.len()),
                ctx,
            ));
        }
        Ok(out)
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![
        Box::new(FirstToken {
            id: "nvmrc",
            globs: &["**/.nvmrc", "**/.node-version"],
            examples: &[".nvmrc", ".node-version"],
            product: "nodejs",
            normalise: nvmrc_version,
        }),
        Box::new(FirstToken {
            id: "python-version",
            globs: &["**/.python-version"],
            examples: &[".python-version"],
            product: "python",
            normalise: numeric,
        }),
        Box::new(FirstToken {
            id: "ruby-version",
            globs: &["**/.ruby-version"],
            examples: &[".ruby-version"],
            product: "ruby",
            normalise: |t| numeric(t.strip_prefix("ruby-").unwrap_or(t)),
        }),
        Box::new(FirstToken {
            id: "java-version",
            globs: &["**/.java-version"],
            examples: &[".java-version"],
            product: DEFAULT_JAVA,
            normalise: numeric,
        }),
        Box::new(ToolVersions),
        Box::new(Mise),
        Box::new(Sdkmanrc),
        Box::new(RustToolchain),
        Box::new(GlobalJson),
        Box::new(GoMod),
    ]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::types::{Ecosystem, Source};

    fn one(path: &str, text: &str, product: &str, version: &str, context: &str) {
        let f = run(path, text);
        assert_eq!(f.len(), 1, "{path}: {f:?}");
        assert_eq!(f[0].product.as_deref(), Some(product), "{path}");
        assert_eq!(f[0].version.as_deref(), Some(version), "{path}");
        assert_eq!(f[0].context, context, "{path}");
        assert_eq!(f[0].source, Source::Versionfile);
        assert_eq!(f[0].ecosystem, Ecosystem::Runtime);
    }

    #[test]
    fn single_token_files() {
        one(
            ".nvmrc",
            "v18.19.0\n",
            "nodejs",
            "18.19.0",
            ".nvmrc v18.19.0",
        );
        one(".nvmrc", "lts/iron\n", "nodejs", "20", ".nvmrc lts/iron");
        one(".node-version", "20\n", "nodejs", "20", ".node-version 20");
        one(
            ".python-version",
            "3.8.18\n",
            "python",
            "3.8.18",
            ".python-version 3.8.18",
        );
        one(
            ".ruby-version",
            "ruby-3.1.4\n",
            "ruby",
            "3.1.4",
            ".ruby-version ruby-3.1.4",
        );
        one(
            ".java-version",
            "17\n",
            "eclipse-temurin",
            "17",
            ".java-version 17",
        );
        one(
            "rust-toolchain",
            "1.70.0\n",
            "rust",
            "1.70.0",
            "rust-toolchain 1.70.0",
        );
        one(
            "rust-toolchain.toml",
            "[toolchain]\nchannel = \"1.70\"\n",
            "rust",
            "1.70",
            "rust-toolchain.toml channel 1.70",
        );
        one(
            "global.json",
            "{ \"sdk\": { \"version\": \"6.0.400\" } }",
            "dotnet",
            "6.0.400",
            "global.json sdk.version 6.0.400",
        );
        one(
            "go.mod",
            "module x\n\ngo 1.21\n",
            "go",
            "1.21",
            "go.mod go 1.21",
        );
    }

    #[test]
    fn tool_versions_one_finding_per_tool_with_exact_ranges() {
        let f = run(
            ".tool-versions",
            "nodejs 18.19.0\npython 3.8.18 3.12.1\nterraform 1.5.7\n",
        );
        let got: Vec<_> = f
            .iter()
            .map(|x| {
                (
                    x.product.clone().unwrap(),
                    x.version.clone().unwrap(),
                    start(x),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("nodejs".into(), "18.19.0".into(), (0, 7)),
                ("python".into(), "3.8.18".into(), (1, 7)),
                ("terraform".into(), "1.5.7".into(), (2, 10)),
            ]
        );
        assert_eq!(f[0].range.end.character, 14);
    }

    #[test]
    fn unknown_tool_is_optional_with_no_product() {
        let f = run(".tool-versions", "foo 1.2\n");
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "foo");
        assert!(f[0].optional);
        assert_eq!(f[0].product, None);
    }

    #[test]
    fn mise_toml_tools() {
        let f = run(
            "mise.toml",
            "[tools]\nnode = \"20\"\npython = [\"3.11\", \"3.12\"]\n",
        );
        let got: Vec<_> = f
            .iter()
            .map(|x| (x.product.clone().unwrap(), x.version.clone().unwrap()))
            .collect();
        assert_eq!(
            got,
            [
                ("nodejs".into(), "20".into()),
                ("python".into(), "3.11".into())
            ]
        );
        assert_eq!(start(&f[1]), (2, 11));
    }

    #[test]
    fn mise_table_value_and_following_lines() {
        let f = run(
            ".mise.toml",
            "[tools]\njava = { version = \"temurin-17\" }\n\"node\" = 'latest'\nruby = \"3.2\" # 3.2\n",
        );
        assert_eq!(f.len(), 2);
        assert_eq!(f[0].product.as_deref(), Some("eclipse-temurin"));
        assert_eq!(f[0].version.as_deref(), Some("17"));
        assert_eq!(start(&f[0]), (1, 20));
        assert_eq!(f[1].product.as_deref(), Some("ruby"));
        assert_eq!(start(&f[1]), (3, 8));
    }

    #[test]
    fn mise_invalid_toml_yields_nothing() {
        assert!(run("mise.toml", "[tools\nnode = ").is_empty());
    }

    #[test]
    fn sdkmanrc_vendor_suffix_maps_product() {
        let f = run(".sdkmanrc", "java=17.0.9-tem\n");
        assert_eq!(f[0].product.as_deref(), Some("eclipse-temurin"));
        assert_eq!(f[0].version.as_deref(), Some("17.0.9"));
        assert_eq!(f[0].raw_version, "17.0.9-tem");
        assert_eq!(f[0].context, ".sdkmanrc java 17.0.9-tem");
        assert_eq!(start(&f[0]), (0, 5));
    }

    #[test]
    fn go_mod_toolchain_line_also_emitted() {
        let f = run("go.mod", "module x\ngo 1.21\ntoolchain go1.22.3\n");
        let v: Vec<_> = f.iter().map(|x| x.version.clone().unwrap()).collect();
        assert_eq!(v, ["1.21", "1.22.3"]);
        assert_eq!(f[1].context, "go.mod toolchain go1.22.3");
        assert_eq!(start(&f[1]), (2, 12));
        assert!(run("go.mod", "go 1.21.x\n").is_empty());
        assert!(run("go.mod", "go 1.21.\n").is_empty());
    }

    #[test]
    fn rust_channels_stable_nightly_beta_emit_nothing() {
        assert!(run("rust-toolchain", "stable\n").is_empty());
        assert!(run(
            "rust-toolchain.toml",
            "[toolchain]\nchannel = \"nightly\"\n"
        )
        .is_empty());
        assert!(run("rust-toolchain", "# c\n\n").is_empty());
    }

    #[test]
    fn crlf_ranges() {
        let f = run(".python-version", "3.8.18\r\n");
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (0, 0, 0, 6)
        );
        let g = run("go.mod", "module x\r\n\r\ngo 1.21\r\n");
        let r = g[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.line, r.end.character),
            (2, 3, 2, 7)
        );
    }

    #[test]
    fn non_ascii_comment_and_bom_columns_are_utf16() {
        // BOM counts as one UTF-16 unit before the token (JS `\s` swallows it).
        let f = run(".nvmrc", "\u{FEFF}20\n");
        assert_eq!(f[0].range.start.character, 1);
        // `# é` comment line first, then a surrogate-pair-bearing tool name before the value.
        let f = run(".tool-versions", "# é\nnodejs\t20\n");
        assert_eq!(start(&f[0]), (1, 7));
        let f = run("mise.toml", "[tools]\n\"nodé😀\" = \"20\"\n");
        assert_eq!(f.len(), 1);
        // "nodé😀" is 6 UTF-16 units + 2 quotes; value starts after the closing quote, ` = "`.
        assert_eq!(start(&f[0]), (1, 12));
        let f = run("go.mod", "// é😀\ngo 1.21\n");
        assert_eq!(start(&f[0]), (1, 3));
        let f = run(".sdkmanrc", "# é😀\njava = 17-tem\n");
        assert_eq!(start(&f[0]), (1, 7));
        // global.json with non-ASCII text before the version.
        let f = run(
            "global.json",
            "{ \"é😀\": 1, \"sdk\": { \"version\": \"6.0.400\" } }",
        );
        assert_eq!(start(&f[0]), (0, 33));
    }

    #[test]
    fn nested_path_matches() {
        assert_eq!(run("apps/web/.nvmrc", "20\n").len(), 1);
    }

    #[test]
    fn comments_and_blanks_ignored() {
        assert_eq!(run(".tool-versions", "# pinned\n\nnodejs 20\n").len(), 1);
        // first meaningful line decides for single-token files
        assert!(run(".nvmrc", "# c\n\nlts/unknown\n20\n").is_empty());
        assert_eq!(start(&run(".nvmrc", "# c\n\n  20 # x\n")[0]), (2, 2));
    }

    #[test]
    fn tool_versions_skips_system_and_path_values() {
        assert!(run(".tool-versions", "nodejs system\nruby path:/x\n").is_empty());
    }

    #[test]
    fn tool_versions_node_v_prefix_and_java() {
        let f = run(
            ".tool-versions",
            "node v20.1.0\njava temurin-17.0.9\njava 11.0.2-amzn\n",
        );
        assert_eq!(f[0].version.as_deref(), Some("20.1.0"));
        assert_eq!(f[0].raw_version, "v20.1.0");
        assert_eq!(f[1].product.as_deref(), Some("eclipse-temurin"));
        assert_eq!(f[1].version.as_deref(), Some("17.0.9"));
        assert_eq!(f[2].version.as_deref(), Some("11.0.2"));
    }

    #[test]
    fn malformed_inputs_never_panic() {
        for p in [
            ".nvmrc",
            ".tool-versions",
            "mise.toml",
            ".sdkmanrc",
            "rust-toolchain",
            "rust-toolchain.toml",
            "global.json",
            "go.mod",
        ] {
            for t in ["", "\n", "\u{0}\u{1}", "[", "{", "é", "\r", "= =", "\"\"\""] {
                let _ = run(p, t);
            }
        }
    }
}
