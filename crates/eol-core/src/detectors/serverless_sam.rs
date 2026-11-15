//! Port of `detectors/serverless-sam.ts`: Lambda `runtime` in `serverless.yml` and `Runtime` in
//! SAM / CloudFormation templates.
//!
//! CloudFormation short-form tags (`!Ref`, `!Sub`, ...) parse as tagged nodes and are never
//! mistaken for a literal runtime. A YAML syntax error, or a stream with several documents (TS
//! `parseDocument` rejects those), is an error, as the TS detector throws.

use super::types::{DetectContext, DetectResult, Detector, Finding, SourceFile};
use super::util::FnDetector;
use crate::types::{Ecosystem, Source};
use crate::yaml::{parse_yaml, NodeKind, PathSeg, ScalarKind, YamlDoc};

fn parse_cfn(text: &str) -> Result<YamlDoc, super::types::DetectError> {
    let doc = parse_yaml(text)?;
    if doc.documents.len() > 1 {
        return Err(super::types::DetectError {
            message: "Source contains multiple documents; please use YAML.parseAllDocuments()"
                .into(),
        });
    }
    Ok(doc)
}

fn runtime_findings(
    file: &SourceFile,
    detector: &str,
    doc: &YamlDoc,
    key_name: &str,
    ok: impl Fn(&[PathSeg]) -> bool,
) -> Vec<Finding> {
    let mut out = Vec::new();
    doc.walk(&mut |path, node| {
        if !matches!(path.last(), Some(PathSeg::Key(k)) if k == key_name) || !ok(path) {
            return;
        }
        if node.tag.is_some() {
            return;
        }
        let NodeKind::Scalar(s) = &node.kind else {
            return;
        };
        if s.kind != ScalarKind::Str || s.value.contains("${") || s.value.starts_with('\0') {
            return;
        }
        let Some(range) = s.range else { return };
        let mut f = Finding::new(
            detector,
            Ecosystem::Runtime,
            "aws-lambda",
            s.value.as_str(),
            Source::Iac,
            &file.path,
            range,
            format!("{} {key_name} {}", file.path, s.value),
        );
        f.product = Some("aws-lambda".into());
        f.version = Some(s.value.clone());
        out.push(f);
    });
    out
}

fn key_at(path: &[PathSeg], i: usize, want: &str) -> bool {
    matches!(path.get(i), Some(PathSeg::Key(k)) if k == want)
}

fn detect_serverless(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let doc = parse_cfn(&file.text)?;
    Ok(runtime_findings(file, "serverless", &doc, "runtime", |p| {
        (p.len() == 2 && key_at(p, 0, "provider")) || (p.len() == 3 && key_at(p, 0, "functions"))
    }))
}

fn detect_sam(file: &SourceFile, _ctx: &dyn DetectContext) -> DetectResult {
    let doc = parse_cfn(&file.text)?;
    let Some(root) = doc.documents.first() else {
        return Ok(Vec::new());
    };
    if root.as_map().is_none() || !(root.has("AWSTemplateFormatVersion") || root.has("Transform")) {
        return Ok(Vec::new());
    }
    Ok(runtime_findings(file, "sam", &doc, "Runtime", |p| {
        (p.len() == 3 && key_at(p, 0, "Globals") && key_at(p, 1, "Function"))
            || (p.len() == 4 && key_at(p, 0, "Resources") && key_at(p, 2, "Properties"))
    }))
}

pub fn detectors() -> Vec<Box<dyn Detector>> {
    vec![
        Box::new(FnDetector {
            id: "serverless",
            globs: &["**/serverless.yml", "**/serverless.yaml"],
            examples: &["serverless.yml", "svc/serverless.yaml"],
            f: detect_serverless,
        }),
        Box::new(FnDetector {
            id: "sam",
            globs: &[
                "**/template.yml",
                "**/template.yaml",
                "**/*.template.yml",
                "**/*.template.yaml",
            ],
            examples: &["template.yaml", "app/template.yml", "stack.template.yaml"],
            f: detect_sam,
        }),
    ]
}

#[cfg(test)]
mod tests {
    use crate::detectors::testutil::*;

    #[test]
    fn serverless_provider_and_function_runtime() {
        let f = run(
            "serverless.yml",
            "provider:\n  name: aws\n  runtime: python3.8\nfunctions:\n  a:\n    runtime: nodejs16.x\n",
        );
        assert_eq!(
            f.iter()
                .map(|f| (f.product.as_deref().unwrap(), f.version.as_deref().unwrap()))
                .collect::<Vec<_>>(),
            [("aws-lambda", "python3.8"), ("aws-lambda", "nodejs16.x")]
        );
        assert_eq!(f[0].detector, "serverless");
        assert_eq!(f[0].context, "serverless.yml runtime python3.8");
        let r = f[0].range;
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (2, 11, 20)
        );
    }

    #[test]
    fn sam_globals_and_resources_with_cfn_tags() {
        let t = "AWSTemplateFormatVersion: \"2010-09-09\"\nGlobals:\n  Function:\n    Runtime: python3.9\nResources:\n  F:\n    Type: AWS::Serverless::Function\n    Properties:\n      Runtime: !Ref Rt\n      CodeUri: !Sub \"${AWS::StackName}\"\n      Role: !GetAtt R.Arn\n      X: !If [a, !Join [\"\", [a, b]], c]\n";
        let f = run("template.yaml", t);
        assert_eq!(
            f.iter()
                .map(|f| f.version.as_deref().unwrap())
                .collect::<Vec<_>>(),
            ["python3.9"]
        );
        assert_eq!(f[0].source, crate::types::Source::Iac);
        assert_eq!(f[0].range.start.line, 3);
        assert_eq!(f[0].detector, "sam");
        assert_eq!(f[0].context, "template.yaml Runtime python3.9");
    }

    #[test]
    fn sam_resource_runtime_literal() {
        let f = run(
            "app.template.yml",
            "Transform: AWS::Serverless-2016-10-31\nResources:\n  F:\n    Properties:\n      Runtime: nodejs18.x\n",
        );
        assert_eq!(
            f.iter()
                .map(|f| f.version.as_deref().unwrap())
                .collect::<Vec<_>>(),
            ["nodejs18.x"]
        );
    }

    #[test]
    fn template_without_format_version_or_transform_is_ignored() {
        assert!(run(
            "template.yaml",
            "Resources:\n  F:\n    Properties:\n      Runtime: python3.9\n"
        )
        .is_empty());
    }

    #[test]
    fn non_string_interpolated_and_tagged_values_are_skipped() {
        assert!(run("serverless.yml", "provider:\n  runtime: 3.9\n").is_empty());
        assert!(run(
            "serverless.yml",
            "provider:\n  runtime: \"${self:custom.rt}\"\n"
        )
        .is_empty());
        assert!(run("serverless.yml", "provider:\n  runtime: !Ref Rt\n").is_empty());
        assert!(run("serverless.yml", "provider:\n  runtime:\n").is_empty());
        // deeper than provider.runtime / functions.<name>.runtime
        assert!(run("serverless.yml", "custom:\n  runtime: python3.8\n").is_empty());
    }

    #[test]
    fn invalid_yaml_and_multi_document_streams_are_errors() {
        assert!(try_run("serverless.yml", "provider: [\n").is_err());
        assert!(try_run("template.yaml", "a: 1\n---\nb: 2\n").is_err());
        assert!(try_run("serverless.yml", "").unwrap().is_empty());
        assert!(try_run("template.yaml", "").unwrap().is_empty());
    }

    #[test]
    fn crlf_tabless_bom_and_non_ascii_positions() {
        // YAML forbids tab indentation, so tabs are only checked inside a scalar value.
        let t = "\u{feff}# é😀\r\nprovider:\r\n  name: \"é\"\r\n  runtime: \"python3.8\" # é😀\r\n";
        let f = run("serverless.yaml", t);
        assert_eq!(f.len(), 1);
        let r = f[0].range;
        // quotes excluded: `  runtime: "` is 12 units
        assert_eq!(
            (r.start.line, r.start.character, r.end.character),
            (3, 12, 21)
        );
    }
}
