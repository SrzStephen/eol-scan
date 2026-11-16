import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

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
