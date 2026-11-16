import { describe, expect, it } from 'vitest';
import { parseHcl, parseHclJson, type HclBody } from '../../src/detectors/util/hcl.js';

const block = (b: HclBody, type: string, ...labels: string[]) =>
  b.blocks.find((x) => x.type === type && labels.every((l, i) => x.labels[i] === l))!;

describe('parseHcl', () => {
  it('nested blocks keep attributes at every depth', () => {
    const src = [
      'resource "azurerm_linux_web_app" "app" {',
      '  name = "x"',
      '  site_config {',
      '    application_stack {',
      '      python_version = "3.8"',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const r = block(parseHcl(src), 'resource', 'azurerm_linux_web_app', 'app');
    const py = r.body.blocks[0]!.body.blocks[0]!.body.attrs.get('python_version')!;
    expect(py).toMatchObject({ kind: 'string', value: '3.8' });
    expect(py.range).toEqual({ start: { line: 4, character: 24 }, end: { line: 4, character: 27 } });
  });

  it('one-line block', () => {
    const b = parseHcl('resource "aws_lambda_function" "f" { runtime = "python3.8" }\n');
    expect(block(b, 'resource', 'aws_lambda_function', 'f').body.attrs.get('runtime')).toMatchObject({ kind: 'string', value: 'python3.8' });
  });

  it('braces inside heredocs and block comments do not change depth', () => {
    const src = [
      'resource "aws_iam_policy" "p" {',
      '  policy = <<-EOF',
      '    { "Statement": [ {',
      '  EOF',
      '}',
      '/* } } { */',
      'resource "aws_eks_cluster" "c" {',
      '  version = "1.29" # trailing { comment',
      '  // another }',
      '}',
    ].join('\n');
    const b = parseHcl(src);
    expect(block(b, 'resource', 'aws_iam_policy', 'p').body.attrs.get('policy')).toMatchObject({ kind: 'string' });
    expect(block(b, 'resource', 'aws_eks_cluster', 'c').body.attrs.get('version')).toMatchObject({ kind: 'string', value: '1.29' });
  });

  it('templates, references, tuples, objects and other expressions', () => {
    const src = [
      'locals {',
      '  a = "${var.x}"',
      '  b = "pg-${var.x}"',
      '  c = var.x',
      '  d = local.cfg.version',
      '  e = [ "a", var.b ]',
      '  f = lookup(var.m, "k")',
      '  g = var.x == "" ? "1.29" : var.x',
      '  h = 13',
      '  i = true',
      '  j = { pg = "13", "my" = var.y }',
      '  k = "a\\"b"',
      '}',
    ].join('\n');
    const l = block(parseHcl(src), 'locals').body.attrs;
    expect(l.get('a')).toMatchObject({ kind: 'template', parts: [{ ref: 'var.x' }] });
    expect(l.get('b')).toMatchObject({ kind: 'template', parts: [{ lit: 'pg-' }, { ref: 'var.x' }] });
    expect(l.get('c')).toMatchObject({ kind: 'ref', ref: 'var.x' });
    expect(l.get('d')).toMatchObject({ kind: 'ref', ref: 'local.cfg.version' });
    expect(l.get('e')!.kind).toBe('tuple');
    expect(l.get('e')!.items!.map((x) => x.kind)).toEqual(['string', 'ref']);
    expect(l.get('f')!.kind).toBe('other');
    expect(l.get('g')!.kind).toBe('other');
    expect(l.get('h')).toMatchObject({ kind: 'number', value: '13' });
    expect(l.get('i')).toMatchObject({ kind: 'bool', value: true });
    expect(l.get('j')!.kind).toBe('object');
    expect(l.get('j')!.entries!.get('pg')).toMatchObject({ kind: 'string', value: '13' });
    expect(l.get('j')!.entries!.get('my')).toMatchObject({ kind: 'ref', ref: 'var.y' });
    expect(l.get('k')).toMatchObject({ kind: 'string', value: 'a"b' });
  });

  it('multi-line expressions continue inside brackets', () => {
    const b = parseHcl('locals {\n  xs = [\n    "a",\n    "b",\n  ]\n  y = "z"\n}\n');
    const l = block(b, 'locals').body.attrs;
    expect(l.get('xs')!.items!.length).toBe(2);
    expect(l.get('y')).toMatchObject({ kind: 'string', value: 'z' });
  });

  it('variables, modules and tfvars-style top-level attributes', () => {
    const b = parseHcl('variable "k8s" {\n  type = string\n  default = "1.28"\n}\nmodule "eks" {\n  source = "terraform-aws-modules/eks/aws"\n  cluster_version = var.k8s\n}\nregion = "x"\n');
    expect(block(b, 'variable', 'k8s').body.attrs.get('default')).toMatchObject({ value: '1.28' });
    expect(block(b, 'module', 'eks').body.attrs.get('cluster_version')).toMatchObject({ ref: 'var.k8s' });
    expect(b.attrs.get('region')).toMatchObject({ value: 'x' });
  });

  it('directives in strings make the expression other', () => {
    expect(parseHcl('a = "%{ if true }x%{ endif }"\n').attrs.get('a')!.kind).toBe('other');
    expect(parseHcl('a = "$${literal}"\n').attrs.get('a')).toMatchObject({ kind: 'string', value: '${literal}' });
  });
});

describe('parseHclJson', () => {
  it('maps resources, nested blocks, variables and locals onto the same tree', () => {
    const src = JSON.stringify({
      variable: { k8s: { default: '1.28' } },
      locals: { pg: '13' },
      resource: {
        aws_eks_cluster: { main: { version: '${var.k8s}', upgrade_policy: { support_type: 'STANDARD' } } },
        azurerm_linux_web_app: { app: { site_config: [{ application_stack: [{ python_version: '3.9' }] }] } },
      },
    }, null, 2);
    const b = parseHclJson(src);
    expect(block(b, 'variable', 'k8s').body.attrs.get('default')).toMatchObject({ kind: 'string', value: '1.28' });
    expect(block(b, 'locals').body.attrs.get('pg')).toMatchObject({ value: '13' });
    const eks = block(b, 'resource', 'aws_eks_cluster', 'main').body;
    expect(eks.attrs.get('version')).toMatchObject({ kind: 'template', parts: [{ ref: 'var.k8s' }] });
    expect(eks.blocks[0]).toMatchObject({ type: 'upgrade_policy' });
    expect(eks.blocks[0]!.body.attrs.get('support_type')).toMatchObject({ value: 'STANDARD' });
    const app = block(b, 'resource', 'azurerm_linux_web_app', 'app').body;
    const py = app.blocks[0]!.body.blocks[0]!.body.attrs.get('python_version')!;
    expect(py).toMatchObject({ value: '3.9' });
    expect(src.split('\n')[py.range.start.line]).toContain('"3.9"');
  });
});
