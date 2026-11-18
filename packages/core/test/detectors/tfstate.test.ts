import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';
import { invalidJsonMessage, jsonErrorOffset } from '../../src/detectors/tfstate.js';

const run = (path: string, text: string) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, { readFile: () => undefined }));

const state = (resources: unknown[]): string => JSON.stringify({ version: 4, terraform_version: '1.9.0', resources }, null, 2);

describe('tfstate', () => {
  it('v4 state: module resource with index maps through the shared table', () => {
    const text = state([{
      module: 'module.eks', mode: 'managed', type: 'aws_eks_cluster', name: 'this', provider: 'x',
      instances: [{ index_key: 0, attributes: { version: '1.28', upgrade_policy: [{ support_type: 'STANDARD' }] } }],
    }]);
    const f = run('infra/terraform.tfstate', text);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      detector: 'tfstate', product: 'amazon-eks', version: '1.28', source: 'iac', file: 'infra/terraform.tfstate',
      context: 'module.eks.aws_eks_cluster.this[0]', extendedSupport: 'declined',
    });
    expect(f[0]!.extendedSupportReason).toContain('upgrade_policy.support_type');
    const line = text.split('\n')[f[0]!.range.start.line]!;
    expect(line).toContain('"type": "aws_eks_cluster"');
  });
  it('ignores data sources and unknown types', () => {
    expect(run('a.tfstate', state([
      { mode: 'data', type: 'aws_eks_cluster', name: 'd', instances: [{ attributes: { version: '1.28' } }] },
      { mode: 'managed', type: 'aws_s3_bucket', name: 'b', instances: [{ attributes: { version: '1' } }] },
    ]))).toEqual([]);
  });
  it('rds engine discriminator and string index keys', () => {
    const f = run('a.tfstate', state([{
      mode: 'managed', type: 'aws_db_instance', name: 'db',
      instances: [{ index_key: 'main', attributes: { engine: 'postgres', engine_version: '13.7', password: 'hunter2-secret' } }],
    }]));
    expect(f.map(x => [x.product, x.version, x.context])).toEqual([['amazon-rds-postgresql', '13', 'aws_db_instance.db["main"]']]);
  });
  it('*.tfstate.backup is detected', () => {
    const text = state([{ mode: 'managed', type: 'aws_lambda_function', name: 'f', instances: [{ attributes: { runtime: 'nodejs16.x' } }] }]);
    expect(run('terraform.tfstate.backup', text).map(f => f.product)).toEqual(['aws-lambda']);
  });
  it('terraform show -json state recurses child_modules', () => {
    const text = JSON.stringify({
      format_version: '1.0',
      values: { root_module: {
        resources: [{ address: 'aws_lambda_function.f', mode: 'managed', type: 'aws_lambda_function', name: 'f', values: { runtime: 'python3.8' } }],
        child_modules: [{ address: 'module.eks', resources: [
          { address: 'module.eks.aws_eks_cluster.this[0]', mode: 'managed', type: 'aws_eks_cluster', name: 'this', index: 0, values: { version: '1.29' } },
        ], child_modules: [] }],
      } },
    }, null, 2);
    const f = run('show.json', text.length ? text : '');
    expect(f).toEqual([]); // not auto-detected by name
    const d = allDetectors.find(x => x.id === 'tfstate')!;
    const found = d.detect({ path: 'show.json', text }, { readFile: () => undefined });
    expect(found.map(x => [x.product, x.version, x.context])).toEqual([
      ['aws-lambda', 'python3.8', 'aws_lambda_function.f'], ['amazon-eks', '1.29', 'module.eks.aws_eks_cluster.this[0]']]);
    expect(text.split('\n')[found[1]!.range.start.line]).toContain('"address": "module.eks.aws_eks_cluster.this[0]"');
  });
  it('terraform show -json plan reads planned_values', () => {
    const text = JSON.stringify({ planned_values: { root_module: { resources: [
      { address: 'azurerm_kubernetes_cluster.aks', mode: 'managed', type: 'azurerm_kubernetes_cluster', name: 'aks', values: { kubernetes_version: '1.27.3', support_plan: 'AKSLongTermSupport' } },
    ] } } });
    const d = allDetectors.find(x => x.id === 'tfstate')!;
    const f = d.detect({ path: '<stdin>', text }, { readFile: () => undefined });
    expect(f.map(x => [x.product, x.version, x.extendedSupport, x.range.start.line])).toEqual([['azure-kubernetes-service', '1.27', 'enrolled', 0]]);
  });
  it('opt-out defaults apply to state (AKS without support_plan is declined)', () => {
    const f = run('a.tfstate', state([{ mode: 'managed', type: 'azurerm_kubernetes_cluster', name: 'a', instances: [{ attributes: { kubernetes_version: '1.27' } }] }]));
    expect(f[0]!.extendedSupport).toBe('declined');
  });
  it('nested lists (app stack) and list attributes work', () => {
    const f = run('a.tfstate', state([
      { mode: 'managed', type: 'azurerm_linux_web_app', name: 'w', instances: [{ attributes: { site_config: [{ application_stack: [{ python_version: '3.8' }] }] } }] },
      { mode: 'managed', type: 'aws_lambda_layer_version', name: 'l', instances: [{ attributes: { compatible_runtimes: ['python3.8', 'nodejs16.x'] } }] },
    ]));
    expect(f.map(x => [x.product, x.version])).toEqual([['python', '3.8'], ['aws-lambda', 'python3.8'], ['aws-lambda', 'nodejs16.x']]);
  });
  it('never leaks other attribute values (passwords) into the serialised result', () => {
    const text = state([
      { mode: 'managed', type: 'aws_db_instance', name: 'db', instances: [{ attributes: {
        engine: 'mysql', engine_version: '5.7.44', password: 'hunter2-secret', username: 'admin-user', tags: { token: 'tok-abc123' } } }] },
      { mode: 'managed', type: 'aws_eks_cluster', name: 'k', instances: [{ attributes: { version: '1.28', certificate_authority: [{ data: 'CERTDATA-xyz' }] } }] },
    ]);
    const f = run('terraform.tfstate', text);
    expect(f.length).toBe(2);
    const s = JSON.stringify(f);
    for (const secret of ['hunter2-secret', 'admin-user', 'tok-abc123', 'CERTDATA-xyz']) expect(s).not.toContain(secret);
  });
  it('invalid JSON in a .tfstate throws; unrelated JSON yields nothing', () => {
    expect(() => run('a.tfstate', '{ nope')).toThrow();
    const d = allDetectors.find(x => x.id === 'tfstate')!;
    expect(d.detect({ path: 'x.json', text: '{"a":1}' }, { readFile: () => undefined })).toEqual([]);
  });
  it('invalidJsonMessage locates errors without quoting text', () => {
    expect(invalidJsonMessage('{"a":1,\n"b":tru}')).toBe('Not valid JSON at line 2');
    expect(invalidJsonMessage('{"a":"x')).toBe('Not valid JSON (unexpected end of input)');
    expect(invalidJsonMessage('{"a":1}\n\n x')).toBe('Not valid JSON at line 3');
    expect(invalidJsonMessage('[1,\n2,]')).toBe('Not valid JSON at line 2');
    expect(invalidJsonMessage('{"a":"\\q"}')).toBe('Not valid JSON at line 1');
    expect(invalidJsonMessage('\n\n{"a":01}')).toBe('Not valid JSON at line 3');
    expect(jsonErrorOffset('{"a":[1,2,{"b":null}],"c":-1.5e3,"d":"\\u00e9"}')).toBe(46);
  });
  it('parse errors never quote state content (secrets)', () => {
    const text = '{\n  "version": 4,\n  "resources": [{"attributes": {"password": "SENTINEL-pw-value","x":garbage}}]\n}\n';
    let msg = '';
    try { run('a.tfstate', text); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/^Not valid JSON at line 3\b/);
    expect(msg).not.toMatch(/SENTINEL|value|garbage/);
    const d = allDetectors.find(x => x.id === 'tfstate')!;
    let msg2 = '';
    try { d.detect({ path: '<stdin>', text: '{"a":"SENTINEL-secret"' }, { readFile: () => undefined }); } catch (e) { msg2 = (e as Error).message; }
    expect(msg2).toMatch(/^Not valid JSON/);
    expect(msg2).not.toContain('SENTINEL');
  });
  it('minified show-json gives every resource its own position (file and stdin)', () => {
    const lam = (n: string) => ({ address: `aws_lambda_function.${n}`, mode: 'managed', type: 'aws_lambda_function', name: n, values: { runtime: 'python3.8' } });
    const text = JSON.stringify({ values: { root_module: { resources: ['a', 'b', 'c'].map(lam) } } });
    const d = allDetectors.find(x => x.id === 'tfstate')!;
    for (const path of ['plan.json', '<stdin>']) {
      const f = d.detect({ path, text }, { readFile: () => undefined });
      expect(f.map(x => x.range.start.line)).toEqual([0, 0, 0]);
      expect(new Set(f.map(x => x.range.start.character)).size).toBe(3);
      for (const x of f) expect(text.slice(x.range.start.character, x.range.end.character)).toBe(`"address":"${x.context}"`);
    }
  });
  it('never anchors on a key inside an escaped string value', () => {
    const text = state([
      { mode: 'managed', type: 'aws_iam_policy', name: 'p', instances: [{ attributes: { policy: '{"type": "aws_db_instance"}' } }] },
      { mode: 'managed', type: 'aws_db_instance', name: 'db', instances: [{ attributes: { engine: 'mysql', engine_version: '8.0.35' } }] },
    ]);
    const [f] = run('a.tfstate', text);
    expect(text.split('\n')[f!.range.start.line]).toMatch(/^\s*"type": "aws_db_instance",$/);
  });
  it('plan JSON: a node pool whose cluster id is unknown at plan time inherits nothing', () => {
    const id = '/subscriptions/s/resourceGroups/r/providers/Microsoft.ContainerService/managedClusters/c';
    const text = JSON.stringify({ planned_values: { root_module: { resources: [
      { address: 'azurerm_kubernetes_cluster.c', mode: 'managed', type: 'azurerm_kubernetes_cluster', name: 'c', values: { kubernetes_version: '1.28.5', support_plan: 'KubernetesOfficial' } },
      { address: 'azurerm_kubernetes_cluster_node_pool.p', mode: 'managed', type: 'azurerm_kubernetes_cluster_node_pool', name: 'p', values: { orchestrator_version: '1.28.5', kubernetes_cluster_id: id } },
    ] } } }, null, 2);
    const f = allDetectors.find(x => x.id === 'tfstate')!.detect({ path: 'plan.json', text }, { readFile: () => undefined });
    expect(f.find(x => x.context === 'azurerm_kubernetes_cluster.c')!.extendedSupport).toBe('declined');
    const pool = f.find(x => x.context === 'azurerm_kubernetes_cluster_node_pool.p')!;
    expect(pool.extendedSupport).toBeUndefined();
    expect(JSON.stringify(f)).not.toContain('managedClusters');
  });
});
