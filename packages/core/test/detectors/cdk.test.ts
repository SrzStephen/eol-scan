import { describe, expect, it } from 'vitest';
import { scanFiles, slice } from './scan-helper.js';

const rows = (items: { file: string; product?: string; cycle?: string; rawVersion: string; source: string }[]) =>
  items.map((i) => [i.file, i.product ?? null, i.cycle ?? null, i.rawVersion, i.source]);

describe('CDK', () => {
  it('TypeScript Runtime, KubernetesVersion and PostgresEngineVersion enums', async () => {
    const t = [
      "import * as lambda from 'aws-cdk-lib/aws-lambda';",
      "import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';",
      "import * as rds from 'aws-cdk-lib/aws-rds';",
      'new lambda.Function(this, "F", { runtime: lambda.Runtime.NODEJS_16_X });',
      '// runtime: lambda.Runtime.NODEJS_12_X',
      'const s = "Runtime.PYTHON_2_7";',
      'new eks.Cluster(this, "K", { version: KubernetesVersion.V1_27 });',
      'rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_12 });',
      'rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_13_7 });',
      'new synthetics.Canary(this, "C", { runtime: synthetics.Runtime.SYNTHETICS_NODEJS_PUPPETEER_6_2 });',
    ].join('\n');
    const r = await scanFiles({ 'lib/stack.ts': t });
    expect(rows(r.items)).toEqual([
      ['lib/stack.ts', 'aws-lambda', 'nodejs16.x', 'Runtime.NODEJS_16_X', 'iac'],
      ['lib/stack.ts', 'amazon-eks', '1.27', 'KubernetesVersion.V1_27', 'iac'],
      ['lib/stack.ts', 'amazon-rds-postgresql', '12', 'PostgresEngineVersion.VER_12', 'iac'],
    ]);
    expect(slice(t, r.items[0]!.range)).toBe('Runtime.NODEJS_16_X');
    expect(r.items[0]!.detector).toBe('cdk');
  });
  it('Python aws_cdk Runtime.PYTHON_3_8 and other runtime spellings', async () => {
    const t = 'from aws_cdk import aws_lambda as _lambda\n# _lambda.Runtime.PYTHON_3_7\nf = _lambda.Runtime.PYTHON_3_8\ng = _lambda.Runtime.JAVA_8_CORRETTO\nh = _lambda.Runtime.DOTNET_CORE_3_1\ni = _lambda.Runtime.PROVIDED_AL2\nj = _lambda.Runtime.GO_1_X\n';
    const r = await scanFiles({ 'app/stack.py': t });
    expect(r.items.map((i) => [i.product, i.version, i.cycle ?? null])).toEqual([
      ['aws-lambda', 'python3.8', 'python3.8'],
      ['aws-lambda', 'java8.al2', 'java8.al2'],
      ['aws-lambda', 'dotnetcore3.1', 'dotnetcore3.1'],
      ['aws-lambda', 'provided.al2', 'provided.al2'],
      ['aws-lambda', 'go1.x', 'go1.x'],
    ]);
  });
  it('ignores files that do not import aws-cdk-lib / aws_cdk', async () => {
    expect((await scanFiles({ 'x.ts': 'const r = Runtime.NODEJS_16_X;\n' })).items).toEqual([]);
  });
  it('aws-cdk-lib 2.x in package.json and requirements.txt maps to amazon-cdk 2', async () => {
    const r = await scanFiles({
      'package.json': '{ "dependencies": { "aws-cdk-lib": "^2.150.0" } }\n',
      'py/requirements.txt': 'aws-cdk-lib==2.100.0\n',
    });
    expect(r.items.map((i) => [i.file, i.product, i.cycle])).toEqual([['package.json', 'amazon-cdk', '2'], ['py/requirements.txt', 'amazon-cdk', '2']]);
  });
});
