import YAML from 'yaml';
import type { Detector, Finding, SourceFile } from './types.js';
import { parseCfn } from './util/cfn.js';
import { scalarRange, walkPairs } from './util/yaml.js';

/** Files the `sam` detector reads; the cloudformation detector defers Lambda Function runtimes to it there. */
export const SAM_GLOBS = ['**/template.y?(a)ml', '**/*.template.y?(a)ml'];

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
    id: 'sam', globs: SAM_GLOBS, examples: ['template.yaml', 'app/template.yml', 'stack.template.yaml'],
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
