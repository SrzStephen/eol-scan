import { describe, expect, it } from 'vitest';
import { inheritsExtended, matchResource, type Getter, type Value } from '../../src/iac/resources.js';

const attrs = (o: Record<string, string | string[]>) => (path: string): Value | Value[] | undefined => {
  const v = o[path];
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v.map((text) => ({ text })) : { text: v };
};
const tf = (type: string, o: Record<string, string | string[]>) =>
  matchResource('terraform', type, attrs(o)).map((h) => ({ product: h.product, version: h.version, attrPath: h.attrPath, ...(h.extendedSupport ? { es: h.extendedSupport } : {}) }));

describe('matchResource (terraform)', () => {
  it('eks cluster and node group', () => {
    expect(tf('aws_eks_cluster', { version: '1.29' })).toEqual([{ product: 'amazon-eks', version: '1.29', attrPath: 'version' }]);
    expect(tf('aws_eks_node_group', { version: '1.29' })).toEqual([{ product: 'amazon-eks', version: '1.29', attrPath: 'version' }]);
  });
  it('eks upgrade_policy STANDARD declines extended support', () => {
    const [h] = matchResource('terraform', 'aws_eks_cluster', attrs({ version: '1.29', 'upgrade_policy.support_type': 'STANDARD' }));
    expect(h).toMatchObject({ extendedSupport: 'declined', extendedSupportReason: 'upgrade_policy.support_type = STANDARD' });
    expect(tf('aws_eks_cluster', { version: '1.29', 'upgrade_policy.support_type': 'EXTENDED' })[0]!.es).toBe('enrolled');
    expect(tf('aws_eks_cluster', { version: '1.29' })[0]).not.toHaveProperty('es');
  });
  it('rds engines and normalisers', () => {
    expect(tf('aws_db_instance', { engine: 'postgres', engine_version: '16.3' })).toEqual([{ product: 'amazon-rds-postgresql', version: '16', attrPath: 'engine_version' }]);
    expect(tf('aws_db_instance', { engine: 'mysql', engine_version: '8.0.35' })[0]!.version).toBe('8.0.35');
    expect(tf('aws_db_instance', { engine: 'mariadb', engine_version: '10.11.6' })[0]).toMatchObject({ product: 'amazon-rds-mariadb', version: '10.11' });
    expect(tf('aws_db_instance', { engine: 'oracle-ee', engine_version: '19' })).toEqual([]);
    expect(tf('aws_db_instance', { engine: 'postgres' })).toEqual([]);
  });
  it('rds extended support disabled', () => {
    expect(tf('aws_db_instance', { engine: 'postgres', engine_version: '12.19', engine_lifecycle_support: 'open-source-rds-extended-support-disabled' })[0]!.es).toBe('declined');
  });
  it('aurora engines', () => {
    expect(tf('aws_rds_cluster', { engine: 'aurora-postgresql', engine_version: '13.12' })).toEqual([{ product: 'amazon-aurora-postgresql', version: '13', attrPath: 'engine_version' }]);
    expect(tf('aws_rds_cluster', { engine: 'aurora-mysql', engine_version: '8.0.mysql_aurora.3.05.2' })[0]).toMatchObject({ product: 'amazon-aurora-mysql', version: '3' });
    expect(tf('aws_rds_cluster', { engine: 'aurora-mysql', engine_version: '5.7.mysql_aurora.2.11.2' })[0]!.version).toBe('2');
    expect(tf('aws_rds_cluster', { engine: 'aurora-mysql', engine_version: '8.4.mysql_aurora.4.0.0' })[0]!.version).toBe('8.4');
    expect(tf('aws_rds_cluster', { engine: 'postgres', engine_version: '16.1' })[0]!.product).toBe('amazon-rds-postgresql');
    expect(tf('aws_rds_global_cluster', { engine: 'aurora-postgresql', engine_version: '15.4' })[0]!.version).toBe('15');
  });
  it('documentdb, neptune, msk, glue, mq', () => {
    expect(tf('aws_docdb_cluster', { engine_version: '5.0.0' })[0]).toMatchObject({ product: 'amazon-documentdb', version: '5.0' });
    expect(tf('aws_neptune_cluster', { engine_version: '1.3.2.1' })[0]).toMatchObject({ product: 'amazon-neptune', version: '1.3.2.1' });
    expect(tf('aws_msk_cluster', { kafka_version: '3.6.0' })[0]).toMatchObject({ product: 'amazon-msk', version: '3.6' });
    expect(tf('aws_msk_cluster', { kafka_version: '2.8.2.tiered' })[0]!.version).toBe('2.8');
    expect(tf('aws_glue_job', { glue_version: '2.0' })[0]).toMatchObject({ product: 'amazon-glue', version: '2.0' });
    expect(tf('aws_mq_broker', { engine_type: 'ActiveMQ', engine_version: '5.17.6' })[0]).toMatchObject({ product: 'amazon-mq-activemq', version: '5.17' });
    expect(tf('aws_mq_broker', { engine_type: 'RabbitMQ', engine_version: '3.13' })[0]).toMatchObject({ product: 'amazon-mq-rabbitmq', version: '3.13' });
  });
  it('elasticache redis only', () => {
    expect(tf('aws_elasticache_cluster', { engine: 'redis', engine_version: '7.1' })[0]).toMatchObject({ product: 'amazon-elasticache-redis', version: '7' });
    expect(tf('aws_elasticache_cluster', { engine: 'memcached', engine_version: '1.6.22' })).toEqual([]);
    expect(tf('aws_elasticache_replication_group', { engine_version: '6.x' })[0]).toMatchObject({ product: 'amazon-elasticache-redis', version: '6' });
    expect(tf('aws_elasticache_replication_group', { engine: 'valkey', engine_version: '7.2' })).toEqual([]);
  });
  it('opensearch prefix selects product', () => {
    expect(tf('aws_opensearch_domain', { engine_version: 'OpenSearch_2.11' })[0]).toMatchObject({ product: 'amazon-opensearch', version: '2.11' });
    expect(tf('aws_opensearch_domain', { engine_version: 'Elasticsearch_7.10' })[0]).toMatchObject({ product: 'amazon-elasticsearch', version: '7.10' });
    expect(tf('aws_elasticsearch_domain', { elasticsearch_version: '6.8' })[0]).toMatchObject({ product: 'amazon-elasticsearch', version: '6.8' });
  });
  it('lambda runtime and layer compatible_runtimes', () => {
    expect(tf('aws_lambda_function', { runtime: 'python3.8' })).toEqual([{ product: 'aws-lambda', version: 'python3.8', attrPath: 'runtime' }]);
    expect(tf('aws_lambda_layer_version', { compatible_runtimes: ['python3.8', 'nodejs16.x'] }).map((h) => h.version)).toEqual(['python3.8', 'nodejs16.x']);
  });
  it('aks: LTS opt-in, otherwise declined', () => {
    const [plain] = matchResource('terraform', 'azurerm_kubernetes_cluster', attrs({ kubernetes_version: '1.29.2' }));
    expect(plain).toMatchObject({ product: 'azure-kubernetes-service', version: '1.29', extendedSupport: 'declined', extendedSupportReason: 'support_plan is not AKSLongTermSupport' });
    expect(tf('azurerm_kubernetes_cluster', { kubernetes_version: '1.29', support_plan: 'AKSLongTermSupport' })[0]!.es).toBe('enrolled');
    expect(tf('azurerm_kubernetes_cluster_node_pool', { orchestrator_version: '1.28.5' })[0]).toMatchObject({ product: 'azure-kubernetes-service', version: '1.28' });
  });
  it('azure databases', () => {
    expect(tf('azurerm_postgresql_flexible_server', { version: '12' })[0]).toMatchObject({ product: 'azure-database-for-postgresql', version: '12' });
    expect(tf('azurerm_postgresql_server', { version: '11' })[0]!.product).toBe('azure-database-for-postgresql');
    expect(tf('azurerm_mysql_flexible_server', { version: '8.0.21' })[0]).toMatchObject({ product: 'azure-database-for-mysql', version: '8.0' });
  });
  it('app service and function app stacks map to languages', () => {
    expect(tf('azurerm_linux_web_app', { 'site_config.application_stack.python_version': '3.8' })[0]).toMatchObject({ product: 'python', version: '3.8', attrPath: 'site_config.application_stack.python_version' });
    expect(tf('azurerm_linux_function_app', { 'site_config.application_stack.node_version': '18-lts' })[0]).toMatchObject({ product: 'nodejs', version: '18' });
    expect(tf('azurerm_windows_web_app', { 'site_config.application_stack.dotnet_version': 'v6.0' })[0]).toMatchObject({ product: 'dotnet', version: '6.0' });
    expect(tf('azurerm_linux_web_app', { 'site_config.application_stack.java_version': '11' })[0]).toMatchObject({ product: 'microsoft-build-of-openjdk', version: '11' });
    expect(tf('azurerm_windows_function_app', { 'site_config.application_stack.php_version': '8.0' })[0]).toMatchObject({ product: 'php', version: '8.0' });
  });
  it('elastic beanstalk solution stack', () => {
    expect(tf('aws_elastic_beanstalk_environment', { solution_stack_name: '64bit Amazon Linux 2023 v4.3.0 running Python 3.11' }))
      .toEqual([{ product: 'python', version: '3.11', attrPath: 'solution_stack_name' }, { product: 'amazon-linux', version: '2023', attrPath: 'solution_stack_name' }]);
    expect(tf('aws_elastic_beanstalk_environment', { solution_stack_name: '64bit Amazon Linux 2 v5.8.0 running Node.js 14' }).map((h) => [h.product, h.version]))
      .toEqual([['nodejs', '14'], ['amazon-linux', '2']]);
    expect(tf('aws_elastic_beanstalk_environment', { solution_stack_name: '64bit Amazon Linux 2023 v5.1.0 running Tomcat 10 Corretto 17' }).map((h) => [h.product, h.version]))
      .toEqual([['amazon-corretto', '17'], ['amazon-linux', '2023']]);
    expect(tf('aws_elastic_beanstalk_environment', { solution_stack_name: '64bit Amazon Linux 2023 v4.0.0 running Docker' }).map((h) => h.product)).toEqual(['amazon-linux']);
  });
  it('unknown types and unusable values give nothing', () => {
    expect(tf('aws_s3_bucket', { version: '1' })).toEqual([]);
    expect(tf('aws_eks_cluster', {})).toEqual([]);
    expect(tf('aws_eks_cluster', { version: '' })).toEqual([]);
  });
  it('keeps the source value for ranges', () => {
    const range = { start: { line: 3, character: 2 }, end: { line: 3, character: 6 } };
    const [h] = matchResource('terraform', 'aws_eks_cluster', (p) => (p === 'version' ? { text: '1.29', range, via: 'var.k8s' } : undefined));
    expect(h!.raw).toEqual({ text: '1.29', range, via: 'var.k8s' });
  });
});

describe('matchResource parent inheritance', () => {
  const g = (o: Record<string, string>): Getter => (p) => (o[p] !== undefined ? { text: o[p]! } : undefined);
  const pool = g({ orchestrator_version: '1.28.5' });
  it('node pool inherits the cluster status', () => {
    expect(matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool,
      { type: 'azurerm_kubernetes_cluster', get: g({ support_plan: 'AKSLongTermSupport' }), label: 'azurerm_kubernetes_cluster.main' })[0])
      .toMatchObject({ version: '1.28', extendedSupport: 'enrolled' });
    const d = matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool,
      { type: 'azurerm_kubernetes_cluster', get: g({ support_plan: 'KubernetesOfficial' }), label: 'azurerm_kubernetes_cluster.main' })[0]!;
    expect(d.extendedSupport).toBe('declined');
    expect(d.extendedSupportReason).toBe('support_plan = KubernetesOfficial (from cluster azurerm_kubernetes_cluster.main)');
  });
  it('node pool without a parent makes no claim', () => {
    const [h] = matchResource('terraform', 'azurerm_kubernetes_cluster_node_pool', pool);
    expect(h!.extendedSupport).toBeUndefined();
    expect(matchResource('arm', 'Microsoft.ContainerService/managedClusters/agentPools', g({ 'properties.orchestratorVersion': '1.28' }))[0]!.extendedSupport).toBeUndefined();
    expect(inheritsExtended('terraform', 'azurerm_kubernetes_cluster_node_pool')).toBe(true);
    expect(inheritsExtended('terraform', 'azurerm_kubernetes_cluster')).toBe(false);
  });
});
