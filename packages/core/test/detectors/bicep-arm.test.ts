import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';
import { parseBicep } from '../../src/detectors/util/bicep.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => picomatch.isMatch(path, d.globs, { dot: true })).flatMap(d => d.detect({ path, text }, {
    readFile: (p) => files[p],
    listDir: (dir) => Object.keys(files).filter(p => p.slice(0, Math.max(0, p.lastIndexOf('/'))) === dir).map(p => p.slice(p.lastIndexOf('/') + 1)),
  }));
const brief = (fs: ReturnType<typeof run>) => fs.map(f => [f.product, f.version, f.file, f.range.start.line, f.extendedSupport]);

describe('bicep parser', () => {
  it('ignores braces and quotes inside strings and comments', () => {
    const m = parseBicep([
      "// { not a brace '",
      "/* } ' */",
      "param p string = 'a}{b'",
      "resource r 'Microsoft.Web/sites@2023-01-01' = {",
      "  name: 'x${'}'}'",
      "  properties: {",
      "    siteConfig: { linuxFxVersion: 'PYTHON|3.8' } // }}}",
      "  }",
      "}",
      "param after string = '1'",
    ].join('\n'));
    expect(m.resources).toHaveLength(1);
    expect(m.params.get('after')).toBeDefined();
    expect(m.params.get('p')?.value?.kind).toBe('str');
  });
  it('parses multiline strings and nested child resources', () => {
    const m = parseBicep("resource a 'Microsoft.ContainerService/managedClusters@2024-02-01' = {\n  name: '''x}'''\n  resource pool 'agentPools@2024-02-01' = { properties: { orchestratorVersion: '1.27' } }\n}\n");
    expect(m.resources.map(r => r.type)).toEqual(['Microsoft.ContainerService/managedClusters', 'Microsoft.ContainerService/managedClusters/agentPools']);
  });
});

describe('bicep', () => {
  const aks = (v: string) => `param k8sVersion string = '${v}'\nresource aks 'Microsoft.ContainerService/managedClusters@2024-02-01' = {\n  name: 'aks'\n  properties: {\n    kubernetesVersion: k8sVersion\n  }\n}\n`;
  it('resolves param defaults, anchoring at the reference', () => {
    const f = run('main.bicep', aks('1.27'));
    expect(brief(f)).toEqual([['azure-kubernetes-service', '1.27', 'main.bicep', 0, 'declined']]);
    expect(f[0]!.source).toBe('iac');
    expect(f[0]!.anchor?.range.start.line).toBe(4);
  });
  it('literal value, supportPlan enrolled', () => {
    const t = "resource aks 'Microsoft.ContainerService/managedClusters@2024-02-01' = {\n  properties: {\n    kubernetesVersion: '1.27.3'\n    supportPlan: 'AKSLongTermSupport'\n  }\n}\n";
    expect(brief(run('aks.bicep', t))).toEqual([['azure-kubernetes-service', '1.27', 'aks.bicep', 2, 'enrolled']]);
  });
  it('.bicepparam overrides the default', () => {
    const files = { 'infra/main.bicep': aks('1.27'), 'infra/prod.bicepparam': "using './main.bicep'\n\nparam k8sVersion = '1.30'\n", 'infra/other.bicepparam': "using './other.bicep'\nparam k8sVersion = '1.20'\n" };
    const f = run('infra/main.bicep', files['infra/main.bicep'], files);
    expect(brief(f)).toEqual([['azure-kubernetes-service', '1.30', 'infra/prod.bicepparam', 2, 'declined']]);
    expect(f[0]!.anchor).toMatchObject({ file: 'infra/main.bicep' });
  });
  it('parameters.json overrides the default', () => {
    const p = JSON.stringify({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#', contentVersion: '1.0.0.0', parameters: { k8sVersion: { value: '1.29' } } }, null, 2);
    const f = run('main.bicep', aks('1.27'), { 'main.parameters.json': p });
    expect(brief(f).map(r => [r[1], r[2]])).toEqual([['1.29', 'main.parameters.json']]);
  });
  it('web app linuxFxVersion and stack properties', () => {
    const t = "resource app 'Microsoft.Web/sites@2023-01-01' = {\n  properties: {\n    siteConfig: {\n      linuxFxVersion: 'PYTHON|3.8'\n      nodeVersion: '~16'\n      phpVersion: '7.4'\n      javaVersion: '1.8'\n      netFrameworkVersion: 'v6.0'\n    }\n  }\n}\n";
    expect(run('app.bicep', t).map(f => [f.product, f.version])).toEqual([
      ['python', '3.8'], ['nodejs', '16'], ['php', '7.4'], ['microsoft-build-of-openjdk', '8'], ['dotnet', '6.0']]);
  });
  it('linuxFxVersion NODE|18-lts and JAVA|17-java17, dotnetcore', () => {
    const mk = (v: string) => `resource app 'Microsoft.Web/sites@2023-01-01' = {\n  properties: { siteConfig: { linuxFxVersion: '${v}' } }\n}\n`;
    expect(run('a.bicep', mk('NODE|18-lts')).map(f => [f.product, f.version])).toEqual([['nodejs', '18']]);
    expect(run('a.bicep', mk('JAVA|17-java17')).map(f => [f.product, f.version])).toEqual([['microsoft-build-of-openjdk', '17']]);
    expect(run('a.bicep', mk('DOTNETCORE|6.0')).map(f => [f.product, f.version])).toEqual([['dotnet', '6.0']]);
    expect(run('a.bicep', mk('DOCKER|nginx:1.2'))).toEqual([]);
  });
  it('agent pools, separate and inline', () => {
    const t = "resource pool 'Microsoft.ContainerService/managedClusters/agentPools@2024-02-01' = {\n  properties: { orchestratorVersion: '1.26' }\n}\nresource c 'Microsoft.ContainerService/managedClusters@2024-02-01' = {\n  properties: {\n    agentPoolProfiles: [\n      { name: 'a', orchestratorVersion: '1.25' }\n      { name: 'b', orchestratorVersion: '1.24' }\n    ]\n  }\n}\n";
    expect(run('a.bicep', t).map(f => [f.version, f.range.start.line])).toEqual([['1.26', 1], ['1.25', 6], ['1.24', 7]]);
  });
  it('flexible servers', () => {
    const t = "resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2023-06-01-preview' = {\n  properties: { version: '12' }\n}\nresource my 'Microsoft.DBforMySQL/flexibleServers@2023-06-30' = {\n  properties: { version: '5.7' }\n}\n";
    expect(run('db.bicep', t).map(f => [f.product, f.version])).toEqual([['azure-database-for-postgresql', '12'], ['azure-database-for-mysql', '5.7']]);
  });
  it('vars, comments, interpolation, existing and conditionals', () => {
    const t = "var v = '1.26' // '1.1'\nresource old 'Microsoft.ContainerService/managedClusters@2024-02-01' existing = { properties: { kubernetesVersion: '1.1' } }\nresource a 'Microsoft.ContainerService/managedClusters@2024-02-01' = if (true) {\n  properties: { kubernetesVersion: v }\n}\nresource b 'Microsoft.ContainerService/managedClusters@2024-02-01' = [for i in range(0, 2): {\n  properties: { kubernetesVersion: '${v}.1' }\n}]\nresource c 'Microsoft.ContainerService/managedClusters@2024-02-01' = {\n  properties: { kubernetesVersion: cond ? '1.1' : '1.2' }\n}\n";
    expect(run('a.bicep', t).map(f => f.version)).toEqual(['1.26']);
  });
});

describe('ARM json', () => {
  const tpl = (resources: unknown[], extra: object = {}) => JSON.stringify({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', ...extra, resources }, null, 2);
  it('managedClusters kubernetesVersion with supportPlan', () => {
    const t = tpl([{ type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-02-01', name: 'a', properties: { kubernetesVersion: '1.27.1', supportPlan: 'KubernetesOfficial' } }]);
    const f = run('azuredeploy.json', t);
    expect(brief(f)).toEqual([['azure-kubernetes-service', '1.27', 'azuredeploy.json', 9, 'declined']]);
    expect(t.split('\n')[f[0]!.range.start.line]).toContain('"kubernetesVersion"');
  });
  it('parameters defaultValue and parameter-file override', () => {
    const t = tpl([{ type: 'Microsoft.DBforPostgreSQL/flexibleServers', name: 'p', properties: { version: "[parameters('ver')]" } }], { parameters: { ver: { type: 'string', defaultValue: '11' } } });
    expect(brief(run('template.json', t))[0]!.slice(0, 3)).toEqual(['azure-database-for-postgresql', '11', 'template.json']);
    const p = JSON.stringify({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#', parameters: { ver: { value: '14' } } }, null, 2);
    expect(brief(run('template.json', t, { 'template.parameters.json': p })).map(r => [r[1], r[2]])).toEqual([['14', 'template.parameters.json']]);
  });
  it('nested child resources, comments, and sites', () => {
    const t = `{\n  // comment with { brace\n  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",\n  "resources": [\n    { "type": "Microsoft.ContainerService/managedClusters", "properties": {"kubernetesVersion": "1.29"}, "resources": [ { "type": "agentPools", "properties": { "orchestratorVersion": "1.25" } } ] },\n    { "type": "Microsoft.Web/sites", "properties": { "siteConfig": { "linuxFxVersion": "PYTHON|3.8" } } }\n  ]\n}\n`;
    expect(run('azuredeploy.json', t).map(f => [f.product, f.version])).toEqual([['azure-kubernetes-service', '1.29'], ['azure-kubernetes-service', '1.25'], ['python', '3.8']]);
  });
  it('is not confused with CloudFormation or random json', () => {
    expect(run('template.json', '{"Resources":{"F":{"Type":"AWS::Lambda::Function","Properties":{"Runtime":"python3.8"}}}}').map(f => f.detector)).toEqual(['cloudformation']);
    expect(run('template.json', '{"a":1}')).toEqual([]);
    expect(run('azuredeploy.json', 'not json')).toEqual([]);
  });
});

describe('agent pools inherit their cluster (bicep and ARM)', () => {
  const T = 'Microsoft.ContainerService/managedClusters@2024-02-01';
  const P = 'Microsoft.ContainerService/managedClusters/agentPools@2024-02-01';
  const cluster = (plan: string) => `resource aks '${T}' = {\n  properties: { supportPlan: '${plan}', kubernetesVersion: '1.27' }\n}\n`;
  // the cluster's own finding carries the supportPlan too, so pick the pool by its context
  const pool = (fs: ReturnType<typeof run>) => fs.find(f => /pool|user/.test(f.context));
  const poolBicep = `resource pool '${P}' = {\n  parent: aks\n  properties: { orchestratorVersion: '1.27' }\n}\n`;

  it('bicep parent: symbol', () => {
    expect(pool(run('main.bicep', cluster('AKSLongTermSupport') + poolBicep))?.extendedSupport).toBe('enrolled');
    const d = pool(run('main.bicep', cluster('KubernetesOfficial') + poolBicep));
    expect(d?.extendedSupport).toBe('declined');
    expect(d?.extendedSupportReason).toMatch(/\(from cluster aks\)$/);
  });
  it('bicep pool nested in the cluster body', () => {
    const text = `resource aks '${T}' = {\n  properties: { supportPlan: 'AKSLongTermSupport' }\n  resource pool 'agentPools' = {\n    properties: { orchestratorVersion: '1.27' }\n  }\n}\n`;
    expect(pool(run('main.bicep', text))?.extendedSupport).toBe('enrolled');
  });
  it('bicep existing parent gives no claim', () => {
    const p = pool(run('main.bicep', `resource aks '${T}' existing = {\n  name: 'x'\n}\n${poolBicep}`));
    expect(p).toBeDefined();
    expect(p?.extendedSupport).toBeUndefined();
  });

  const arm = (resources: unknown[]) => JSON.stringify({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', resources });
  const aksRes = (extra: object = {}) => ({ type: 'Microsoft.ContainerService/managedClusters', name: 'aks1', properties: { supportPlan: 'AKSLongTermSupport', kubernetesVersion: '1.27' }, ...extra });
  const poolRes = (name: string) => ({ type: 'Microsoft.ContainerService/managedClusters/agentPools', name, properties: { orchestratorVersion: '1.27' } });
  it('ARM nested pool', () => {
    const fs = run('azuredeploy.json', arm([aksRes({ resources: [{ type: 'agentPools', name: 'user', properties: { orchestratorVersion: '1.27' } }] })]));
    expect(pool(fs)?.extendedSupport).toBe('enrolled');
  });
  it('ARM top-level pool with literal cluster/pool name', () => {
    expect(pool(run('azuredeploy.json', arm([aksRes(), poolRes('aks1/user')])))?.extendedSupport).toBe('enrolled');
  });
  it('ARM declined pool names its literal-named cluster', () => {
    const cl = aksRes({ properties: { supportPlan: 'KubernetesOfficial' } });
    const nested = pool(run('azuredeploy.json', arm([{ ...cl, resources: [{ type: 'agentPools', name: 'user', properties: { orchestratorVersion: '1.27' } }] }])));
    expect(nested?.extendedSupport).toBe('declined');
    expect(nested?.extendedSupportReason).toMatch(/\(from cluster aks1\)$/);
    const top = pool(run('azuredeploy.json', arm([cl, poolRes('aks1/user')])));
    expect(top?.extendedSupportReason).toMatch(/\(from cluster aks1\)$/);
  });
  it('ARM declined pool names an expression-named cluster by its raw name', () => {
    const cl = aksRes({ name: "[parameters('clusterName')]", properties: { supportPlan: 'KubernetesOfficial' }, resources: [{ type: 'agentPools', name: 'user', properties: { orchestratorVersion: '1.27' } }] });
    const p = pool(run('azuredeploy.json', arm([cl])));
    expect(p?.extendedSupport).toBe('declined');
    expect(p?.extendedSupportReason).toMatch(/\(from cluster \[parameters\('clusterName'\)\]\)$/);
  });
  it('ARM existing cluster gives no claim (nested and cluster/pool literal)', () => {
    const ex = { type: 'Microsoft.ContainerService/managedClusters', name: 'aks1', existing: true };
    const nested = pool(run('azuredeploy.json', arm([{ ...ex, resources: [{ type: 'agentPools', name: 'user', properties: { orchestratorVersion: '1.27' } }] }])));
    expect(nested).toBeDefined();
    expect(nested?.extendedSupport).toBeUndefined();
    const top = pool(run('azuredeploy.json', arm([ex, poolRes('aks1/user')])));
    expect(top).toBeDefined();
    expect(top?.extendedSupport).toBeUndefined();
  });
  it('ARM expression name gives no parent', () => {
    const p = pool(run('azuredeploy.json', arm([aksRes(), poolRes("[concat(parameters('c'), '/user')]")])));
    expect(p).toBeDefined();
    expect(p?.extendedSupport).toBeUndefined();
  });
});
