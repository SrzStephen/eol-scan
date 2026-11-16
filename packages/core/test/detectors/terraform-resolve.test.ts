import { describe, expect, it } from 'vitest';
import { terraformDetectors } from '../../src/detectors/terraform.js';
import type { DetectContext, Finding } from '../../src/detectors/types.js';

const det = terraformDetectors[0]!;

/** Runs the terraform detector over every .tf/.tf.json/.tofu file in `files`, sharing one context. */
function scanAll(files: Record<string, string>, ctxSpy?: (p: string) => void): Finding[] {
  const ctx: DetectContext = {
    readFile: (p) => { ctxSpy?.(p); return files[p]; },
    listDir: (d) => Object.keys(files).filter((p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') === d).map((p) => p.slice(p.lastIndexOf('/') + 1)),
  };
  return Object.keys(files).sort().filter((p) => /\.(tf|tf\.json|tofu)$/.test(p)).flatMap((path) => det.detect({ path, text: files[path]! }, ctx));
}
const brief = (fs: Finding[]) => fs.map((f) => [f.product, f.version, f.file, f.range.start.line, f.anchor?.file, f.anchor?.range.start.line]);

describe('terraform resolution', () => {
  it('nested application_stack', () => {
    const f = scanAll({ 'main.tf': 'resource "azurerm_linux_web_app" "a" {\n  site_config {\n    application_stack {\n      python_version = "3.8"\n    }\n  }\n}\n' });
    expect(brief(f)).toEqual([['python', '3.8', 'main.tf', 3, undefined, undefined]]);
  });

  it('var default, overridden by terraform.tfvars, then auto.tfvars in lexical order', () => {
    const base = {
      'variables.tf': 'variable "k8s" {\n  default = "1.27"\n}\n',
      'main.tf': 'resource "aws_eks_cluster" "c" {\n  version = var.k8s\n}\n',
    };
    expect(brief(scanAll(base))).toEqual([['amazon-eks', '1.27', 'variables.tf', 1, 'main.tf', 1]]);
    expect(brief(scanAll({ ...base, 'terraform.tfvars': 'k8s = "1.28"\n' }))).toEqual([['amazon-eks', '1.28', 'terraform.tfvars', 0, 'main.tf', 1]]);
    const auto = { ...base, 'terraform.tfvars': 'k8s = "1.28"\n', 'a.auto.tfvars': 'k8s = "1.29"\n', 'z.auto.tfvars': 'k8s = "1.30"\n' };
    expect(brief(scanAll(auto))[0]!.slice(0, 3)).toEqual(['amazon-eks', '1.30', 'z.auto.tfvars']);
    expect(brief(scanAll({ ...base, 'terraform.tfvars.json': '{ "k8s": "1.26" }' }))[0]!.slice(0, 3)).toEqual(['amazon-eks', '1.26', 'terraform.tfvars.json']);
  });

  it('context names the resource and the variable chain', () => {
    const f = scanAll({ 'main.tf': 'variable "k8s" {\n  default = "1.27"\n}\nresource "aws_eks_cluster" "c" {\n  version = var.k8s\n}\n' });
    expect(f[0]!.context).toBe('main.tf aws_eks_cluster.c version 1.27 (var.k8s)');
  });

  it('locals resolve through variables and objects', () => {
    const f = scanAll({ 'main.tf': [
      'variable "pg" {\n  default = "13.4"\n}',
      'locals {\n  pg = var.pg\n  versions = { eks = "1.29" }\n}',
      'resource "aws_db_instance" "d" {\n  engine = "postgres"\n  engine_version = local.pg\n}',
      'resource "aws_eks_cluster" "c" {\n  version = local.versions.eks\n}',
    ].join('\n') });
    expect(f.map((x) => [x.product, x.version])).toEqual([['amazon-rds-postgresql', '13'], ['amazon-eks', '1.29']]);
  });

  it('templates of references resolve', () => {
    const f = scanAll({ 'main.tf': 'variable "major" {\n  default = "1"\n}\nresource "aws_eks_cluster" "c" {\n  version = "${var.major}.29"\n}\n' });
    expect(f.map((x) => x.version)).toEqual(['1.29']);
  });

  it('unresolvable expressions give nothing', () => {
    expect(scanAll({ 'main.tf': 'resource "aws_eks_cluster" "c" {\n  version = var.missing\n}\nresource "aws_lambda_function" "f" {\n  runtime = lookup(var.m, "x")\n}\n' })).toEqual([]);
  });

  it('well-known registry modules', () => {
    const f = scanAll({ 'main.tf': [
      'module "eks" {',
      '  source = "terraform-aws-modules/eks/aws"',
      '  version = "~> 20.0"',
      '  cluster_version = "1.29"',
      '  cluster_upgrade_policy = { support_type = "STANDARD" }',
      '}',
      'module "db" {',
      '  source = "registry.terraform.io/terraform-aws-modules/rds-aurora/aws"',
      '  engine = "aurora-postgresql"',
      '  engine_version = "14.9"',
      '}',
    ].join('\n') });
    expect(f.map((x) => [x.product, x.version, x.range.start.line, x.extendedSupport])).toEqual([
      ['amazon-eks', '1.29', 3, 'declined'], ['amazon-aurora-postgresql', '14', 9, undefined]]);
    expect(f[0]!.context).toBe('main.tf module.eks (terraform-aws-modules/eks/aws) cluster_version 1.29');
  });

  it('local modules receive literal inputs', () => {
    const f = scanAll({
      'main.tf': 'module "db" {\n  source = "./modules/db"\n  pg_version = "12.19"\n}\n',
      'modules/db/main.tf': 'variable "pg_version" {}\nresource "aws_db_instance" "this" {\n  engine = "postgres"\n  engine_version = var.pg_version\n}\n',
    });
    expect(brief(f)).toEqual([['amazon-rds-postgresql', '12', 'main.tf', 2, 'modules/db/main.tf', 3]]);
  });

  it('.tf.json resources', () => {
    const f = scanAll({ 'main.tf.json': JSON.stringify({ resource: { aws_lambda_function: { f: { runtime: 'python3.8' } } } }, null, 2) });
    expect(f.map((x) => [x.product, x.version, x.file])).toEqual([['aws-lambda', 'python3.8', 'main.tf.json']]);
  });

  it('required_version maps to opentofu when the repo uses OpenTofu', () => {
    const tf = 'terraform {\n  required_version = ">= 1.6.0"\n}\n';
    expect(scanAll({ 'main.tf': tf }).map((x) => x.product)).toEqual(['terraform']);
    expect(scanAll({ 'main.tf': tf, '.opentofu-version': '1.6.0\n' }).map((x) => x.product)).toEqual(['opentofu']);
    expect(scanAll({ 'main.tofu': tf }).map((x) => x.product)).toEqual(['opentofu']);
  });

  it('carries extended-support opt-out to the finding', () => {
    const f = scanAll({ 'main.tf': 'resource "aws_eks_cluster" "c" {\n  version = "1.29"\n  upgrade_policy {\n    support_type = "STANDARD"\n  }\n}\n' });
    expect(f[0]).toMatchObject({ extendedSupport: 'declined', extendedSupportReason: 'upgrade_policy.support_type = STANDARD' });
  });

  it('parses each directory once per scan', () => {
    const reads = new Map<string, number>();
    scanAll({
      'a.tf': 'resource "aws_eks_cluster" "c" {\n  version = var.v\n}\n',
      'b.tf': 'variable "v" {\n  default = "1.29"\n}\n',
      'terraform.tfvars': 'v = "1.30"\n',
    }, (p) => reads.set(p, (reads.get(p) ?? 0) + 1));
    expect(Math.max(...reads.values())).toBe(1);
  });
});
