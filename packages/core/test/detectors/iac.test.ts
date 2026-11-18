import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';
import { scanFiles } from './scan-helper.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p] }));

it('terraform required_version, lambda runtime, rds engine_version, eks version', () => {
  const tf = [
    'terraform {',
    '  required_version = ">= 1.5.0"',
    '}',
    'resource "aws_lambda_function" "f" {',
    '  runtime = "nodejs16.x"',
    '}',
    'resource "aws_db_instance" "db" {',
    '  engine         = "postgres"',
    '  engine_version = "13.7"',
    '}',
    'resource "aws_rds_cluster" "c" {',
    '  engine         = "aurora-mysql"',
    '  engine_version = "8.0.mysql_aurora.3.04.0"',
    '}',
    'resource "aws_eks_cluster" "k" {',
    '  version = "1.28"',
    '}',
  ].join('\n');
  const found = run('main.tf', tf);
  expect(found.map(f => [f.product, f.version, f.range.start.line])).toEqual([
    ['terraform', '1.5.0', 1], ['aws-lambda', 'nodejs16.x', 4], ['amazon-rds-postgresql', '13', 8], ['amazon-aurora-mysql', '3', 12], ['amazon-eks', '1.28', 15]]);
  expect(found.map(f => f.source)).toEqual(['range', 'iac', 'iac', 'iac', 'iac']);
});
it('terraform ~> uses ruby semantics', () => expect(run('main.tf', 'terraform {\n  required_version = "~> 1.5"\n}\n').map(f => f.version)).toEqual(['1.5']));
it('engine mysql → amazon-rds-mysql', () => {
  const tf = 'resource "aws_db_instance" "db" {\n  engine_version = "8.0.35"\n  engine = "mysql"\n}\n';
  expect(run('main.tf', tf).map(f => [f.product, f.version, f.range.start.line])).toEqual([['amazon-rds-mysql', '8.0.35', 1]]);
});
it('variables/interpolations are skipped', () => expect(run('main.tf', 'resource "aws_lambda_function" "f" {\n  runtime = var.rt\n}\n')).toEqual([]));
it('interpolated strings are skipped', () => expect(run('main.tf', 'resource "aws_lambda_function" "f" {\n  runtime = "${var.rt}"\n}\n')).toEqual([]));
it('version outside aws_eks_cluster yields nothing', () => {
  expect(run('main.tf', 'resource "aws_instance" "x" {\n  version = "1.28"\n}\n')).toEqual([]);
  expect(run('main.tf', 'terraform {\n  version = "1.28"\n}\n')).toEqual([]);
});
it('serverless provider.runtime and per-function runtime', () => {
  expect(run('serverless.yml', 'provider:\n  name: aws\n  runtime: python3.8\nfunctions:\n  a:\n    runtime: nodejs16.x\n').map(f => [f.product, f.version])).toEqual([['aws-lambda', 'python3.8'], ['aws-lambda', 'nodejs16.x']]);
});
it('SAM Globals and Resources Runtime with CFN tags', () => {
  const t = 'AWSTemplateFormatVersion: "2010-09-09"\nGlobals:\n  Function:\n    Runtime: python3.9\nResources:\n  F:\n    Type: AWS::Serverless::Function\n    Properties:\n      Runtime: !Ref Rt\n      CodeUri: !Sub "${AWS::StackName}"\n      Role: !GetAtt R.Arn\n      X: !If [a, !Join ["", [a, b]], c]\n';
  const found = run('template.yaml', t);
  expect(found.map(f => f.version)).toEqual(['python3.9']);
  expect(found[0]!.source).toBe('iac');
  expect(found[0]!.range.start.line).toBe(3);
});
it('SAM resource Runtime literal', () => {
  expect(run('app.template.yml', 'Transform: AWS::Serverless-2016-10-31\nResources:\n  F:\n    Properties:\n      Runtime: nodejs18.x\n').map(f => f.version)).toEqual(['nodejs18.x']);
});
it('template.yaml without AWSTemplateFormatVersion or Transform is ignored', () => {
  expect(run('template.yaml', 'Resources:\n  F:\n    Properties:\n      Runtime: python3.9\n')).toEqual([]);
});

const cfn = (lines: string[]): string => lines.join('\n') + '\n';

it('cloudformation: EKS cluster Version with short-form tags elsewhere in the template', () => {
  const t = cfn([
    'AWSTemplateFormatVersion: "2010-09-09"',
    'Resources:',
    '  K:',
    '    Type: AWS::EKS::Cluster',
    '    Properties:',
    '      Name: !Sub "${AWS::StackName}-k"',
    '      RoleArn: !GetAtt R.Arn',
    '      Version: "1.28"',
    '      UpgradePolicy:',
    '        SupportType: STANDARD',
  ]);
  const f = run('infra/stack.template.yaml', t).filter(x => x.detector === 'cloudformation');
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ product: 'amazon-eks', version: '1.28', source: 'iac', extendedSupport: 'declined', context: 'infra/stack.template.yaml K' });
  expect(f[0]!.extendedSupportReason).toContain('UpgradePolicy.SupportType');
  expect(f[0]!.range).toEqual({ start: { line: 7, character: 16 }, end: { line: 7, character: 20 } });
});

it('cloudformation: Aurora cluster with EngineLifecycleSupport disabled is declined', () => {
  const t = cfn([
    'Resources:',
    '  C:',
    '    Type: AWS::RDS::DBCluster',
    '    Properties:',
    '      Engine: aurora-postgresql',
    '      EngineVersion: 11.9',
    '      EngineLifecycleSupport: open-source-rds-extended-support-disabled',
  ]);
  const f = run('template.yaml', t).filter(x => x.detector === 'cloudformation');
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ product: 'amazon-aurora-postgresql', version: '11', rawVersion: '11.9', extendedSupport: 'declined' });
  expect(f[0]!.extendedSupportReason).toContain('EngineLifecycleSupport');
});

it('cloudformation: !Ref to a Parameter Default, and Fn::Ref-style JSON Ref', () => {
  const y = cfn([
    'AWSTemplateFormatVersion: "2010-09-09"',
    'Parameters:',
    '  PgVersion:',
    '    Type: String',
    '    Default: "13.7"',
    'Resources:',
    '  D:',
    '    Type: AWS::RDS::DBInstance',
    '    Properties:',
    '      Engine: postgres',
    '      EngineVersion: !Ref PgVersion',
    '  E:',
    '    Type: AWS::RDS::DBInstance',
    '    Properties:',
    '      Engine: postgres',
    '      EngineVersion: !Ref Unknown',
    '  F:',
    '    Type: AWS::RDS::DBInstance',
    '    Properties:',
    '      Engine: postgres',
    '      EngineVersion: !Sub "${X}"',
  ]);
  const f = run('template.yml', y).filter(x => x.detector === 'cloudformation');
  expect(f.map(x => [x.product, x.version, x.range.start.line])).toEqual([['amazon-rds-postgresql', '13', 10]]);
});

it('cloudformation: JSON template', () => {
  const t = JSON.stringify({
    AWSTemplateFormatVersion: '2010-09-09',
    Parameters: { V: { Type: 'String', Default: '3.8' } },
    Resources: {
      B: { Type: 'AWS::AmazonMQ::Broker', Properties: { EngineType: 'ACTIVEMQ', EngineVersion: { Ref: 'V' } } },
      M: { Type: 'AWS::MSK::Cluster', Properties: { KafkaVersion: '2.8.1' } },
    },
  }, null, 2);
  const f = run('app.template.json', t);
  expect(f.map(x => [x.detector, x.product, x.version])).toEqual([['cloudformation', 'amazon-mq-activemq', '3.8'], ['cloudformation', 'amazon-msk', '2.8']]);
  expect(t.split('\n')[f[1]!.range.start.line]).toContain('KafkaVersion');
});

it('cloudformation: Lambda LayerVersion CompatibleRuntimes (list), and non-templates are ignored', () => {
  const t = cfn([
    'AWSTemplateFormatVersion: "2010-09-09"',
    'Resources:',
    '  L:',
    '    Type: AWS::Lambda::LayerVersion',
    '    Properties:',
    '      CompatibleRuntimes:',
    '        - python3.8',
    '        - nodejs20.x',
  ]);
  expect(run('template.yaml', t).filter(x => x.detector === 'cloudformation').map(x => [x.product, x.version, x.range.start.line])).toEqual([['aws-lambda', 'python3.8', 6], ['aws-lambda', 'nodejs20.x', 7]]);
  expect(run('template.json', '{"name": "x", "Resources": {"a": {"Type": "Other"}}}')).toEqual([]);
  expect(run('template.yaml', 'Resources:\n  K:\n    Type: AWS::EKS::Cluster\n    Properties:\n      Version: "1.20"\n').filter(x => x.detector === 'cloudformation')).toHaveLength(1);
});

it('cloudformation: JSON template reports Lambda Function Runtime; YAML is also reported by sam (the engine merges the pair)', () => {
  const j = JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09', Resources: { F: { Type: 'AWS::Lambda::Function', Properties: { Runtime: 'python3.8' } } } }, null, 2);
  const f = run('template.json', j);
  expect(f.map(x => [x.detector, x.product, x.version])).toEqual([['cloudformation', 'aws-lambda', 'python3.8']]);
  expect(j.split('\n')[f[0]!.range.start.line]).toContain('Runtime');
  const y = cfn(['AWSTemplateFormatVersion: "2010-09-09"', 'Resources:', '  F:', '    Type: AWS::Lambda::Function', '    Properties:', '      Runtime: python3.8']);
  expect(run('template.yaml', y).map(x => [x.detector, x.version])).toEqual([['sam', 'python3.8'], ['cloudformation', 'python3.8']]);
});

it('cloudformation: malformed input returns [] without throwing', () => {
  expect(() => run('template.json', '{ "Resources": ')).not.toThrow();
  expect(run('template.json', '{ "Resources": ').filter(x => x.detector === 'cloudformation')).toEqual([]);
});

it('cloudformation: Aurora MySQL cycle and !Ref to an unquoted numeric Default', () => {
  const t = cfn([
    'AWSTemplateFormatVersion: "2010-09-09"',
    'Parameters:',
    '  V:',
    '    Type: String',
    '    Default: 13.7',
    'Resources:',
    '  A:',
    '    Type: AWS::RDS::DBCluster',
    '    Properties:',
    '      Engine: aurora-mysql',
    '      EngineVersion: 8.0.mysql_aurora.3.05.2',
    '  D:',
    '    Type: AWS::RDS::DBInstance',
    '    Properties:',
    '      Engine: postgres',
    '      EngineVersion: !Ref V',
  ]);
  const f = run('template.yaml', t).filter(x => x.detector === 'cloudformation');
  expect(f.map(x => [x.product, x.version, x.rawVersion])).toEqual([['amazon-aurora-mysql', '3', '8.0.mysql_aurora.3.05.2'], ['amazon-rds-postgresql', '13', '13.7']]);
});

it('cloudformation: Lambda runtime in cloudformation.yaml (not a SAM glob) is reported exactly once', () => {
  const y = cfn(['AWSTemplateFormatVersion: "2010-09-09"', 'Resources:', '  F:', '    Type: AWS::Lambda::Function', '    Properties:', '      Runtime: python3.8']);
  for (const p of ['cloudformation.yaml', 'infra/cloudformation.yml']) {
    expect(run(p, y).map(x => [x.detector, x.product, x.version])).toEqual([['cloudformation', 'aws-lambda', 'python3.8']]);
  }
});

const samHead = 'AWSTemplateFormatVersion: "2010-09-09"\nTransform: AWS::Serverless-2016-10-31\n';
it('SAM template: !Ref runtime resolves through the parameter default', async () => {
  const r = await scanFiles({ 'template.yaml': `${samHead}Parameters:\n  Rt:\n    Type: String\n    Default: python3.8\nResources:\n  Fn:\n    Type: AWS::Lambda::Function\n    Properties:\n      Runtime: !Ref Rt\n` });
  expect(r.items.filter(i => i.product === 'aws-lambda').map(i => i.version)).toEqual(['python3.8']);
});
it('SAM template: a literal runtime is reported once', async () => {
  const r = await scanFiles({ 'template.yaml': `${samHead}Resources:\n  Fn:\n    Type: AWS::Lambda::Function\n    Properties:\n      Runtime: python3.8\n` });
  expect(r.items.filter(i => i.product === 'aws-lambda')).toHaveLength(1);
});
