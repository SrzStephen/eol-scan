//! Port of `detectors/terraform.ts`: `required_version`, Lambda runtimes, RDS engine versions and
//! EKS versions in `*.tf` files. A line-based scan (no HCL parser), like the TS detector.

use std::collections::HashMap;

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::line_index::LineIndex;
use super::util::{re, FnDetector};
use crate::ranges::{lower_bound, RangeFlavor};
use crate::types::{Ecosystem, Source};

/// A quoted attribute value and its byte span in the file.
struct Attr {
    value: String,
    start: usize,
    end: usize,
}

struct Block {
    terraform: bool,
    ty: String,
    attrs: HashMap<String, Attr>,
}

/// Brace depth change of a line, ignoring braces in strings and trailing comments.
fn depth_delta(line: &str) -> i32 {
    let mut d = 0;
    let mut in_str = false;
    let mut it = line.chars().peekable();
    while let Some(c) = it.next() {
        if in_str {
            if c == '\\' {
                it.next();
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => in_str = true,
            '#' => break,
            '/' if it.peek() == Some(&'/') => break,
            '{' => d += 1,
            '}' => d -= 1,
            _ => {}
        }
    }
    d
}

fn detect(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let ix = LineIndex::new(&file.text);
    let mut out: Vec<Finding> = Vec::new();
    let attr_re = re!(r#"^(\s*)([A-Za-z_][\w-]*)\s*=\s*"([^"\n]*)""#);
    let block_re = re!(r#"^\s*(?:(terraform)|resource\s+"([^"]+)"\s+"[^"]*")\s*\{"#);
    let mut depth: i32 = 0;
    let mut block: Option<Block> = None;
    let mut offset = 0usize;
    for line in file.text.split('\n') {
        let base = offset;
        offset += line.len() + 1;
        if depth == 0 {
            if let Some(m) = block_re.captures(line) {
                block = Some(Block {
                    terraform: m.get(1).is_some(),
                    ty: m.get(2).map_or("", |t| t.as_str()).to_string(),
                    attrs: HashMap::new(),
                });
            }
        } else if depth == 1 {
            if let Some(b) = block.as_mut() {
                let caps = attr_re.captures(line);
                if let Some((Some(whole), Some(name), Some(value))) =
                    caps.map(|m| (m.get(0), m.get(2), m.get(3)))
                {
                    let v = value.as_str();
                    if !v.contains("${") && !v.contains("%{") {
                        let start = base + whole.end() - v.len() - 1;
                        b.attrs.insert(
                            name.as_str().to_string(),
                            Attr {
                                value: v.to_string(),
                                start,
                                end: start + v.len(),
                            },
                        );
                    }
                }
            }
        }
        continue_after(&mut depth, line, &mut block, &mut out, file, &ix);
    }
    out.sort_by_key(|f| f.range.start.line);
    Ok(out)
}

/// `depth += depthDelta(line); if (depth <= 0) { depth = 0; flush the open block }`.
fn continue_after(
    depth: &mut i32,
    line: &str,
    block: &mut Option<Block>,
    out: &mut Vec<Finding>,
    file: &SourceFile,
    ix: &LineIndex,
) {
    *depth += depth_delta(line);
    if *depth <= 0 {
        *depth = 0;
        if let Some(b) = block.take() {
            flush(&b, out, file, ix);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn push(
    out: &mut Vec<Finding>,
    file: &SourceFile,
    ix: &LineIndex,
    product: &str,
    a: &Attr,
    source: Source,
    what: &str,
    version: Option<String>,
) {
    let mut f = Finding::new(
        "terraform",
        Ecosystem::Runtime,
        product,
        a.value.as_str(),
        source,
        &file.path,
        ix.range(a.start, a.end),
        format!("{} {what} {}", file.path, a.value),
    );
    f.product = Some(product.to_string());
    f.version = version;
    out.push(f);
}

fn flush(b: &Block, out: &mut Vec<Finding>, file: &SourceFile, ix: &LineIndex) {
    let a = &b.attrs;
    let starts_digit = |s: &str| s.starts_with(|c: char| c.is_ascii_digit());
    if b.terraform {
        if let Some(rv) = a.get("required_version") {
            // TS passes the `ruby` flavor.
            let v = lower_bound(&rv.value, RangeFlavor::Ruby);
            push(
                out,
                file,
                ix,
                "terraform",
                rv,
                Source::Range,
                "required_version",
                v,
            );
        }
    } else if b.ty == "aws_lambda_function" {
        if let Some(rt) = a.get("runtime") {
            push(
                out,
                file,
                ix,
                "aws-lambda",
                rt,
                Source::Iac,
                "runtime",
                Some(rt.value.clone()),
            );
        }
    } else if b.ty == "aws_db_instance" || b.ty == "aws_rds_cluster" {
        let engine = a.get("engine").map(|e| e.value.as_str());
        let product = match engine {
            Some("postgres") => Some("amazon-rds-postgresql"),
            Some("mysql") => Some("amazon-rds-mysql"),
            _ => None,
        };
        if let (Some(product), Some(ev)) = (product, a.get("engine_version")) {
            if starts_digit(&ev.value) {
                // MySQL cycles are major.minor; PostgreSQL versions are kept as written.
                let version = if product == "amazon-rds-mysql" {
                    ev.value.split('.').take(2).collect::<Vec<_>>().join(".")
                } else {
                    ev.value.clone()
                };
                let what = format!("{} engine_version", b.ty);
                push(
                    out,
                    file,
                    ix,
                    product,
                    ev,
                    Source::Iac,
                    &what,
                    Some(version),
                );
            }
        }
    } else if b.ty == "aws_eks_cluster" {
        if let Some(v) = a.get("version") {
            if starts_digit(&v.value) {
                push(
                    out,
                    file,
                    ix,
                    "amazon-eks",
                    v,
                    Source::Iac,
                    "version",
                    Some(v.value.clone()),
                );
            }
        }
    }
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![Box::new(FnDetector {
        id: "terraform",
        globs: &["**/*.tf"],
        examples: &["main.tf", "infra/network.tf"],
        f: detect,
    })]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;
    use crate::types::Source;

    fn summary(f: &[crate::detectors::Finding]) -> Vec<(String, String, u32)> {
        f.iter()
            .map(|f| {
                (
                    f.product.clone().unwrap(),
                    f.version.clone().unwrap(),
                    f.range.start.line,
                )
            })
            .collect()
    }

    fn s(a: &str, b: &str, c: u32) -> (String, String, u32) {
        (a.into(), b.into(), c)
    }

    #[test]
    fn required_version_lambda_rds_eks() {
        let tf = [
            "terraform {",
            "  required_version = \">= 1.5.0\"",
            "}",
            "resource \"aws_lambda_function\" \"f\" {",
            "  runtime = \"nodejs16.x\"",
            "}",
            "resource \"aws_db_instance\" \"db\" {",
            "  engine         = \"postgres\"",
            "  engine_version = \"13.7\"",
            "}",
            "resource \"aws_rds_cluster\" \"c\" {",
            "  engine         = \"aurora-mysql\"",
            "  engine_version = \"8.0.mysql_aurora.3.04.0\"",
            "}",
            "resource \"aws_eks_cluster\" \"k\" {",
            "  version = \"1.28\"",
            "}",
        ]
        .join("\n");
        let f = run("main.tf", &tf);
        assert_eq!(
            summary(&f),
            [
                s("terraform", "1.5.0", 1),
                s("aws-lambda", "nodejs16.x", 4),
                s("amazon-rds-postgresql", "13.7", 8),
                s("amazon-eks", "1.28", 15)
            ]
        );
        assert_eq!(
            f.iter().map(|f| f.source).collect::<Vec<_>>(),
            [Source::Range, Source::Iac, Source::Iac, Source::Iac]
        );
        assert_eq!(f[0].context, "main.tf required_version >= 1.5.0");
        assert_eq!(f[2].context, "main.tf aws_db_instance engine_version 13.7");
        assert_eq!(f[0].name, "terraform");
        assert_eq!(f[0].raw_version, ">= 1.5.0");
        let r = f[0].range;
        assert_eq!((r.start.character, r.end.character), (22, 30));
    }

    #[test]
    fn tilde_arrow_uses_ruby_semantics() {
        let f = run(
            "main.tf",
            "terraform {\n  required_version = \"~> 1.5\"\n}\n",
        );
        assert_eq!(f[0].version.as_deref(), Some("1.5"));
    }

    #[test]
    fn mysql_engine_maps_to_rds_mysql() {
        let tf = "resource \"aws_db_instance\" \"db\" {\n  engine_version = \"8.0.35\"\n  engine = \"mysql\"\n}\n";
        assert_eq!(
            summary(&run("main.tf", tf)),
            [s("amazon-rds-mysql", "8.0", 1)]
        );
    }

    #[test]
    fn variables_and_interpolations_are_skipped() {
        assert!(run(
            "main.tf",
            "resource \"aws_lambda_function\" \"f\" {\n  runtime = var.rt\n}\n"
        )
        .is_empty());
        assert!(run(
            "main.tf",
            "resource \"aws_lambda_function\" \"f\" {\n  runtime = \"${var.rt}\"\n}\n"
        )
        .is_empty());
        assert!(run(
            "main.tf",
            "resource \"aws_lambda_function\" \"f\" {\n  runtime = \"%{ if x }a%{ endif }\"\n}\n"
        )
        .is_empty());
    }

    #[test]
    fn version_outside_eks_yields_nothing() {
        assert!(run(
            "main.tf",
            "resource \"aws_instance\" \"x\" {\n  version = \"1.28\"\n}\n"
        )
        .is_empty());
        assert!(run("main.tf", "terraform {\n  version = \"1.28\"\n}\n").is_empty());
    }

    #[test]
    fn nested_blocks_comments_and_braces_in_strings() {
        let tf = "resource \"aws_lambda_function\" \"f\" {\n  tags = {\n    runtime = \"nodejs12.x\"\n  }\n  description = \"a { b\" # }\n  runtime = \"python3.9\"\n}\n";
        assert_eq!(
            summary(&run("main.tf", tf)),
            [s("aws-lambda", "python3.9", 5)]
        );
    }

    #[test]
    fn crlf_tabs_bom_and_non_ascii() {
        let tf = "\u{feff}# é😀\r\nterraform {\r\n\trequired_version = \"é >= 1.2\"\r\n}\r\n";
        let f = run("a/b.tf", tf);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].version.as_deref(), Some("1.2"));
        let r = f[0].range;
        // tab + `required_version = "` = 1 + 20
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 21, 21 + 8)
        );
    }

    #[test]
    fn odd_files_do_not_panic() {
        assert!(run("main.tf", "").is_empty());
        assert!(run("main.tf", "}\n}\n{\n").is_empty());
        assert!(run("main.tf", "terraform { required_version = \">= 1\" }").is_empty());
        assert!(run("main.tf", "terraform {\n  required_version = \"1.0\"").is_empty());
    }
}
