import { describe, expect, it } from 'vitest';
import { scanFiles } from './scan-helper.js';

// AKS has no default extended support: inline pools follow the cluster's own attribute; standalone pools inherit from a linked parent, or make no claim.
const aks = (items: { product?: string; tier: string; extendedSupport?: string }[]) =>
  items.filter((i) => i.product === 'azure-kubernetes-service').map((i) => [i.tier, i.extendedSupport]);

describe('AKS pools follow their cluster; no claim without one', () => {
  it('azurerm_kubernetes_cluster_node_pool 1.32 → no extended claim without a parent', async () => {
    const r = await scanFiles({ 'main.tf': 'resource "azurerm_kubernetes_cluster_node_pool" "p" {\n  orchestrator_version = "1.32"\n}\n' });
    expect(aks(r.items)).toEqual([['eoss', undefined]]);
  });
  it('ARM inline agentPoolProfiles 1.32 → red; enrolled with cluster supportPlan', async () => {
    const t = (plan: string) => JSON.stringify({
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      resources: [{ type: 'Microsoft.ContainerService/managedClusters', properties: { ...plan ? { supportPlan: plan } : {}, agentPoolProfiles: [{ name: 'a', orchestratorVersion: '1.32' }] } }],
    }, null, 2);
    expect(aks((await scanFiles({ 'azuredeploy.json': t('') })).items)).toEqual([['red', 'declined']]);
    expect(aks((await scanFiles({ 'azuredeploy.json': t('AKSLongTermSupport') })).items)).toEqual([['eoss', 'enrolled']]);
  });
  it('managedClusters/agentPools 1.32 → no extended claim without a parent', async () => {
    const r = await scanFiles({ 'main.bicep': "resource pool 'Microsoft.ContainerService/managedClusters/agentPools@2024-02-01' = {\n  properties: { orchestratorVersion: '1.32' }\n}\n" });
    expect(aks(r.items)).toEqual([['eoss', undefined]]);
  });
  it('ansible azure_rm_aks 1.32 → red', async () => {
    const r = await scanFiles({ 'roles/k8s/tasks/main.yml': '- name: aks\n  azure.azcollection.azure_rm_aks:\n    name: c\n    kubernetes_version: "1.32.1"\n' });
    expect(aks(r.items)).toEqual([['red', 'declined']]);
  });
});

describe('terraform node pools inherit the linked cluster', () => {
  const cluster = (plan: string) => `variable "plan" {\n  default = "${plan}"\n}\nresource "azurerm_kubernetes_cluster" "main" {\n  support_plan = var.plan\n}\n`;
  const pool = (id: string) => `resource "azurerm_kubernetes_cluster_node_pool" "p" {\n  kubernetes_cluster_id = ${id}\n  orchestrator_version = "1.27"\n}\n`;
  const poolItem = (items: { product?: string; extendedSupport?: string; message?: string }[]) =>
    items.filter((i) => i.product === 'azure-kubernetes-service');
  it('enrolled cluster across files', async () => {
    const r = await scanFiles({ 'cluster.tf': cluster('AKSLongTermSupport'), 'pools.tf': pool('azurerm_kubernetes_cluster.main.id') });
    expect(poolItem(r.items).map((i) => i.extendedSupport)).toEqual(['enrolled']);
  });
  it('declined cluster names the cluster', async () => {
    const r = await scanFiles({ 'cluster.tf': cluster('KubernetesOfficial'), 'pools.tf': pool('azurerm_kubernetes_cluster.main.id') });
    const p = poolItem(r.items);
    expect(p.map((i) => i.extendedSupport)).toEqual(['declined']);
    expect(p[0]!.message).toMatch(/\(from cluster azurerm_kubernetes_cluster\.main\)/);
  });
  it('indexed cluster reference links', async () => {
    const r = await scanFiles({ 'cluster.tf': cluster('AKSLongTermSupport'), 'pools.tf': pool('azurerm_kubernetes_cluster.main[0].id') });
    expect(poolItem(r.items).map((i) => i.extendedSupport)).toEqual(['enrolled']);
  });
  it('data source cluster makes no claim', async () => {
    const r = await scanFiles({ 'cluster.tf': cluster('AKSLongTermSupport'), 'pools.tf': pool('data.azurerm_kubernetes_cluster.x.id') });
    expect(poolItem(r.items).map((i) => i.extendedSupport)).toEqual([undefined]);
  });
  it('local child module links its own cluster', async () => {
    const r = await scanFiles({
      'main.tf': 'module "aks" {\n  source = "./modules/aks"\n}\n',
      'modules/aks/cluster.tf': cluster('AKSLongTermSupport'),
      'modules/aks/pools.tf': pool('azurerm_kubernetes_cluster.main.id'),
    });
    expect(poolItem(r.items).map((i) => i.extendedSupport)).toEqual(['enrolled']);
  });
});
