import { describe, expect, it } from 'vitest';
import { scanFiles } from './scan-helper.js';

// AKS has no default extended support: inline pools follow the cluster's own attribute; standalone pools inherit from a linked parent, or make no claim.
const aks = (items: { product?: string; tier: string; extendedSupport?: string }[]) =>
  items.filter((i) => i.product === 'azure-kubernetes-service').map((i) => [i.tier, i.extendedSupport]);

describe('AKS pools follow the cluster: default declined', () => {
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
