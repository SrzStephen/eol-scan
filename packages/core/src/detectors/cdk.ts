import type { Detector, Finding } from './types.js';
import { maskNonCode } from './util/literals.js';
import { rangeAt } from './util/position.js';

// Spec section 5.5: CDK enum members in source files that import aws-cdk-lib (JS/TS) or aws_cdk (Python).
// The shared IaC resource table maps resource attributes, not enum names, so the mapping is local.

/** `NODEJS_16_X` -> `nodejs16.x`, `PYTHON_3_8` -> `python3.8`, ... (the aws-lambda cycle names). */
function lambdaRuntime(e: string): string | undefined {
  const fixed: Record<string, string> = {
    JAVA_8_CORRETTO: 'java8.al2', GO_1_X: 'go1.x', PROVIDED: 'provided', PROVIDED_AL2: 'provided.al2', PROVIDED_AL2023: 'provided.al2023',
  };
  if (fixed[e]) return fixed[e];
  let m = /^NODEJS_(\d+)_X$/.exec(e);
  if (m) return `nodejs${m[1]}.x`;
  m = /^(PYTHON|RUBY|DOTNET_CORE)_(\d+)_(\d+)$/.exec(e);
  if (m) return `${m[1]!.toLowerCase().replace('_', '')}${m[2]}.${m[3]}`;
  m = /^(JAVA|DOTNET)_(\d+)$/.exec(e);
  return m ? `${m[1]!.toLowerCase()}${m[2]}` : undefined;
}

/** `V1_27` -> `1.27`, `VER_12_5` -> `12.5`. */
const dotted = (prefix: string) => (e: string): string | undefined =>
  new RegExp(`^${prefix}(\\d+(?:_\\d+)*)$`).exec(e)?.[1]!.replace(/_/g, '.');

const ENUMS: { cls: string; product: string; version: (member: string) => string | undefined }[] = [
  { cls: 'Runtime', product: 'aws-lambda', version: lambdaRuntime },
  { cls: 'KubernetesVersion', product: 'amazon-eks', version: dotted('V') },
  { cls: 'PostgresEngineVersion', product: 'amazon-rds-postgresql', version: dotted('VER_') },
];
const ENUM_RE = new RegExp(`(?<![\\w$])(${ENUMS.map((x) => x.cls).join('|')})\\.([A-Z][A-Z0-9_]*)\\b`, 'g');
const CDK_IMPORT = /aws-cdk-lib|aws_cdk/;

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

const cdk: Detector = {
  id: 'cdk', globs: ['**/*.{ts,js,mjs,cjs,py}'],
  examples: ['lib/stack.ts', 'lib/stack.js', 'lib/stack.mjs', 'lib/stack.cjs', 'app/stack.py'],
  scope: 'source',
  detect(file) {
    if (!CDK_IMPORT.test(file.text)) return [];
    // Comments and strings are blanked so commented-out code and text mentioning an enum are not reported.
    // Members of other `Runtime` enums (synthetics.Runtime.SYNTHETICS_*) do not map and are skipped.
    const code = maskNonCode(file.text, file.path.endsWith('.py') ? 'python' : 'c');
    const out: Finding[] = [];
    for (const m of code.matchAll(ENUM_RE)) {
      const [raw, cls, member] = m as unknown as [string, string, string];
      const e = ENUMS.find((x) => x.cls === cls)!;
      const version = e.version(member);
      if (version === undefined) continue;
      out.push({
        detector: 'cdk', ecosystem: 'runtime', name: e.product, product: e.product, version, rawVersion: raw, source: 'iac',
        file: file.path, range: rangeAt(file.text, m.index, m.index + raw.length), context: `${baseName(file.path)} ${raw}`,
      });
    }
    return out;
  },
};

export const cdkDetectors: Detector[] = [cdk];
