import YAML from 'yaml';
import type { Detector, Finding, SourceFile } from './types.js';
import { scalarRange, walkPairs } from './util/yaml.js';

/**
 * CloudFormation intrinsic short-form tags, accepted as opaque values so parsing never fails on them.
 * Each tag is registered for scalar, sequence and map nodes; the resolved value is a plain placeholder
 * string, so these nodes are never mistaken for a literal runtime.
 */
const CFN_TAGS = ['!Ref', '!Sub', '!GetAtt', '!If', '!Join', '!Select', '!Split', '!FindInMap', '!ImportValue', '!Base64', '!Equals', '!Not', '!And', '!Or', '!Condition', '!GetAZs', '!Cidr', '!Transform']
  .flatMap((tag): (YAML.ScalarTag | YAML.CollectionTag)[] => [
    { tag, resolve: (value: string) => `\u0000cfn${value}` },
    { tag, collection: 'seq' },
    { tag, collection: 'map' },
  ]);

function parseCfn(text: string): YAML.Document.Parsed | undefined {
  const doc = YAML.parseDocument(text, { keepSourceTokens: true, customTags: CFN_TAGS });
  if (doc.errors[0]) throw doc.errors[0];
  return doc;
}

function runtimeFindings(file: SourceFile, detector: string, doc: YAML.Document.Parsed, keyName: string, ok: (path: (string | number)[]) => boolean): Finding[] {
  const out: Finding[] = [];
  walkPairs(doc, (path, node) => {
    if (path[path.length - 1] !== keyName || !ok(path) || !YAML.isScalar(node) || node.tag || typeof node.value !== 'string') return;
    const v = node.value;
    if (v.includes('${') || v.startsWith('\u0000')) return;
    out.push({
      detector, ecosystem: 'runtime', name: 'aws-lambda', product: 'aws-lambda', version: v, rawVersion: v, source: 'iac',
      file: file.path, range: scalarRange(file.text, node), context: `${file.path} ${keyName} ${v}`,
    });
  });
  return out;
}

export const serverlessSamDetectors: Detector[] = [
  {
    id: 'serverless', globs: ['**/serverless.y?(a)ml'], examples: ['serverless.yml', 'svc/serverless.yaml'],
    detect(file) {
      const doc = parseCfn(file.text);
      if (!doc) return [];
      return runtimeFindings(file, 'serverless', doc, 'runtime', (p) =>
        (p.length === 2 && p[0] === 'provider') || (p.length === 3 && p[0] === 'functions'));
    },
  },
  {
    id: 'sam', globs: ['**/template.y?(a)ml', '**/*.template.y?(a)ml'], examples: ['template.yaml', 'app/template.yml', 'stack.template.yaml'],
    detect(file) {
      const doc = parseCfn(file.text);
      const root = doc?.contents;
      if (!doc || !YAML.isMap(root) || !(root.has('AWSTemplateFormatVersion') || root.has('Transform'))) return [];
      return runtimeFindings(file, 'sam', doc, 'Runtime', (p) =>
        (p.length === 3 && p[0] === 'Globals' && p[1] === 'Function') ||
        (p.length === 4 && p[0] === 'Resources' && p[2] === 'Properties'));
    },
  },
];
