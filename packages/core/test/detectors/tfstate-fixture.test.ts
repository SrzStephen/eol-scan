/**
 * End-to-end checks against a committed, synthetic Terraform v4 state file
 * (`fixtures/tfstate/terraform.tfstate`). It is shaped like real `terraform apply` output: providers, schema
 * versions, `private`, `sensitive_attributes`, `outputs`, count / for_each index keys, nested modules, empty-string
 * attribute filler, and Terraform's writer order (module, then mode with "data" before "managed", then type, name).
 * Every Terraform resource type in `src/iac/resources.json` appears at least once, across AWS and Azure.
 * All values are synthetic; `SYNTHETIC-SECRET-do-not-leak` marks every secret-bearing attribute.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config/defaults.js';
import { tfstateDetectors } from '../../src/detectors/tfstate.js';
import type { Finding } from '../../src/detectors/types.js';
import { scan, type ScanResult } from '../../src/engine/scan.js';
import { catalog } from './scan-helper.js';

const dir = fileURLToPath(new URL('../fixtures/tfstate/', import.meta.url));
const text = readFileSync(`${dir}terraform.tfstate`, 'utf8');
const lines = text.split('\n');
const table = JSON.parse(readFileSync(new URL('../../src/iac/resources.json', import.meta.url), 'utf8')) as { terraform: Record<string, unknown> };
const SECRETS = ['SYNTHETIC-SECRET-do-not-leak', 'SYNTHETIC-CERT-DATA', 'synthetic_admin', 'eyJzY2hlbWFfdmVyc2lvbiI6IjEifQ==', 'managedClusters/aks-'];

const findings: Finding[] = tfstateDetectors[0]!.detect({ path: 'terraform.tfstate', text }, { readFile: () => undefined });
const row = (f: Finding) => [f.context, f.product, f.version, f.extendedSupport ?? null];
/** `module.a.module.b.aws_x.name["k"]` -> { module: 'module.a.module.b', type: 'aws_x', name: 'name' } */
const parse = (address: string) => {
  const m = /^((?:module\.[^.]+\.)*)([a-z0-9_]+)\.([A-Za-z0-9_-]+)(?:\[.*\])?$/.exec(address)!;
  return { module: m[1]!.replace(/\.$/, ''), type: m[2]!, name: m[3]! };
};
const isAws = (f: Finding) => parse(f.context).type.startsWith('aws_');
const isAzure = (f: Finding) => parse(f.context).type.startsWith('azurerm_');

describe('synthetic terraform.tfstate fixture', () => {
  it('is a well-formed v4 state that every finding comes from', () => {
    const doc = JSON.parse(text) as { version: number; resources: unknown[] };
    expect(doc.version).toBe(4);
    expect(findings).toHaveLength(40);
    expect(findings.every(f => isAws(f) || isAzure(f))).toBe(true);
    expect(findings.every(f => f.detector === 'tfstate' && f.source === 'iac' && f.file === 'terraform.tfstate')).toBe(true);
  });

  it('covers every Terraform resource type in the mapping table', () => {
    const seen = new Set(findings.map(f => parse(f.context).type));
    expect(Object.keys(table.terraform).filter(t => !seen.has(t))).toEqual([]);
  });

  describe('AWS', () => {
    it('maps each resource to the right product, version and extended-support status', () => {
      expect(findings.filter(isAws).map(row)).toEqual([
        ['aws_db_instance.app', 'amazon-rds-postgresql', '14', 'declined'],
        ['aws_db_instance.legacy[0]', 'amazon-rds-mysql', '5.7.44', 'enrolled'],
        ['aws_db_instance.legacy[1]', 'amazon-rds-mysql', '5.7.44', 'enrolled'],
        ['aws_db_instance.reporting', 'amazon-rds-mariadb', '10.6', null],
        ['aws_docdb_cluster.docs', 'amazon-documentdb', '4.0', null],
        ['aws_elastic_beanstalk_environment.web', 'python', '3.8', null],
        ['aws_elastic_beanstalk_environment.web', 'amazon-linux', '2', null],
        ['aws_elasticache_cluster.sessions', 'amazon-elasticache-redis', '6', null],
        ['aws_elasticache_replication_group.cache', 'amazon-elasticache-redis', '7', null],
        ['aws_elasticsearch_domain.logs', 'amazon-elasticsearch', '6.8', null],
        ['aws_glue_job.etl', 'amazon-glue', '3.0', null],
        ['aws_lambda_function.api', 'aws-lambda', 'nodejs18.x', null],
        ['aws_lambda_function.workers["ingest"]', 'aws-lambda', 'python3.9', null],
        ['aws_lambda_function.workers["notify"]', 'aws-lambda', 'python3.12', null],
        ['aws_lambda_layer_version.shared', 'aws-lambda', 'python3.9', null],
        ['aws_lambda_layer_version.shared', 'aws-lambda', 'python3.10', null],
        ['aws_mq_broker.events', 'amazon-mq-activemq', '5.17', null],
        ['aws_msk_cluster.stream', 'amazon-msk', '3.5', null],
        ['aws_neptune_cluster.graph', 'amazon-neptune', '1.2.1.0', null],
        ['aws_opensearch_domain.search', 'amazon-opensearch', '2.11', null],
        ['aws_opensearch_domain.search_legacy', 'amazon-elasticsearch', '7.10', null],
        ['aws_rds_cluster.aurora_mysql', 'amazon-aurora-mysql', '3', 'enrolled'],
        ['aws_rds_cluster.aurora_pg', 'amazon-aurora-postgresql', '15', null],
        ['aws_rds_global_cluster.global', 'amazon-aurora-mysql', '2', 'declined'],
        ['module.eks.aws_eks_cluster.this[0]', 'amazon-eks', '1.29', 'enrolled'],
        ['module.eks.aws_eks_node_group.this["default"]', 'amazon-eks', '1.29', null],
        ['module.eks.aws_eks_node_group.this["gpu"]', 'amazon-eks', '1.29', null],
        ['module.eks_standard.aws_eks_cluster.standard', 'amazon-eks', '1.30', 'declined'],
        ['module.platform.module.db.aws_db_instance.this', 'amazon-rds-postgresql', '12', null],
      ]);
    });
    it('explains declined extended support with the attribute that declined it', () => {
      const why = Object.fromEntries(findings.filter(f => f.extendedSupport === 'declined').map(f => [f.context, f.extendedSupportReason]));
      expect(why['aws_db_instance.app']).toBe('engine_lifecycle_support = open-source-rds-extended-support-disabled');
      expect(why['module.eks_standard.aws_eks_cluster.standard']).toBe('upgrade_policy.support_type = STANDARD');
    });
    it('skips data sources, unmapped resources and image-based Lambdas with an empty runtime', () => {
      const ctx = findings.map(f => f.context);
      for (const absent of ['aws_lambda_function.container', 'aws_s3_bucket.artifacts', 'aws_vpc.main', 'module.eks.aws_iam_role.cluster[0]'])
        expect(ctx).not.toContain(absent);
      expect(ctx.some(c => c.startsWith('data.'))).toBe(false);
      expect(findings.some(f => f.version === '11.22' || f.version === '1.23')).toBe(false); // data.aws_db_instance.shared, data.aws_eks_cluster
    });
  });

  describe('Azure', () => {
    it('maps each resource to the right product, version and extended-support status', () => {
      expect(findings.filter(isAzure).map(row)).toEqual([
        ['azurerm_kubernetes_cluster.aks', 'azure-kubernetes-service', '1.28', 'declined'],
        ['azurerm_kubernetes_cluster.aks_lts', 'azure-kubernetes-service', '1.27', 'enrolled'],
        ['azurerm_kubernetes_cluster_node_pool.lts', 'azure-kubernetes-service', '1.27', 'enrolled'],
        ['azurerm_kubernetes_cluster_node_pool.user', 'azure-kubernetes-service', '1.28', 'declined'],
        ['azurerm_linux_function_app.fn', 'nodejs', '18', null],
        ['azurerm_linux_web_app.web', 'python', '3.9', null],
        ['azurerm_mysql_flexible_server.mysql', 'azure-database-for-mysql', '8.0', null],
        ['azurerm_postgresql_flexible_server.pg', 'azure-database-for-postgresql', '13', null],
        ['azurerm_postgresql_server.pg_single', 'azure-database-for-postgresql', '11', null],
        ['azurerm_windows_function_app.fn', 'microsoft-build-of-openjdk', '17', null],
        ['azurerm_windows_web_app.web', 'dotnet', '6.0', null],
      ]);
    });
    it('AKS: KubernetesOfficial is declined, a node pool inherits its cluster status, AKSLongTermSupport is enrolled', () => {
      const why = Object.fromEntries(findings.filter(isAzure).map(f => [f.context, f.extendedSupportReason]));
      expect(why['azurerm_kubernetes_cluster.aks']).toBe('support_plan = KubernetesOfficial');
      expect(why['azurerm_kubernetes_cluster_node_pool.user']).toBe('support_plan = KubernetesOfficial (from cluster azurerm_kubernetes_cluster.aks)');
      expect(why['azurerm_kubernetes_cluster.aks_lts']).toBeUndefined();
    });
    it('app stacks ignore the empty-string attributes Terraform writes for unset languages', () => {
      const apps = findings.filter(f => /_(web|function)_app\./.test(f.context));
      expect(apps).toHaveLength(4);
      expect(new Set(apps.map(f => f.context)).size).toBe(4); // one language per app, not one per empty *_version
    });
    it('skips unmapped resources', () => expect(findings.map(f => f.context)).not.toContain('azurerm_resource_group.rg'));
  });

  it('anchors every finding on its own resource, not an earlier one of the same type or a data source', () => {
    for (const f of findings) {
      const { module, type, name } = parse(f.context);
      const at = f.range.start.line;
      expect(lines[at], f.context).toContain(`"type": "${type}"`);
      expect(lines[at + 1], f.context).toContain(`"name": "${name}"`);
      expect(lines[at - 1], f.context).toContain('"mode": "managed"');
      if (module) expect(lines[at - 2], f.context).toContain(`"module": "${module}"`);
      else expect(lines[at - 2], f.context).not.toContain('"module"');
      expect(lines[at]!.slice(f.range.start.character, f.range.end.character)).toBe(`"type": "${type}"`);
    }
  });

  it('never copies secrets, credentials or private blobs into findings', () => {
    const s = JSON.stringify(findings);
    for (const secret of SECRETS) expect(s).not.toContain(secret);
    expect(text).toContain(SECRETS[0]); // the fixture really does contain them
  });

  describe('full scan() of the fixture directory', () => {
    let result: ScanResult;
    beforeAll(async () => { result = await scan({ root: dir, config: DEFAULT_CONFIG, catalog, today: '2026-11-17' }); });
    const tiers = () => Object.fromEntries(result.items.map(i => [`${i.context} ${i.product}`, [i.cycle, i.tier, i.extendedSupport ?? null]]));

    it('scans cleanly and never leaks secrets into items or messages', () => {
      expect(result.errors).toEqual([]);
      const s = JSON.stringify(result);
      for (const secret of SECRETS) expect(s).not.toContain(secret);
    });
    it('instances of one resource on one line at one version collapse to a single item', () => {
      // legacy[0]/[1] and the default/gpu node groups share their resource's anchor line and version.
      expect(result.items).toHaveLength(findings.length - 2);
      const ctx = result.items.map(i => i.context);
      expect(ctx).toContain('aws_db_instance.legacy[0]');
      expect(ctx).not.toContain('aws_db_instance.legacy[1]');
    });
    it('classifies AWS resources against the catalog', () => {
      expect(tiers()).toMatchObject({
        'aws_db_instance.app amazon-rds-postgresql': ['14', 'ok', 'declined'],
        'aws_db_instance.legacy[0] amazon-rds-mysql': ['5.7', 'eoss', 'enrolled'],
        'aws_elastic_beanstalk_environment.web amazon-linux': ['2', 'red', null],
        'aws_elastic_beanstalk_environment.web python': ['3.8', 'red', null],
        'aws_elasticache_cluster.sessions amazon-elasticache-redis': ['6', 'eoss', null],
        'aws_lambda_function.api aws-lambda': ['nodejs18.x', 'orange', null],
        'aws_lambda_function.workers["notify"] aws-lambda': ['python3.12', 'ok', null],
        'aws_mq_broker.events amazon-mq-activemq': ['5.17', 'red', null],
        'aws_neptune_cluster.graph amazon-neptune': ['1.2.1.0', 'yellow', null],
        'aws_rds_cluster.aurora_mysql amazon-aurora-mysql': ['3', 'ok', 'enrolled'],
        'aws_rds_global_cluster.global amazon-aurora-mysql': ['2', 'red', 'declined'],
        'module.eks.aws_eks_cluster.this[0] amazon-eks': ['1.29', 'red', 'enrolled'],
        'module.eks_standard.aws_eks_cluster.standard amazon-eks': ['1.30', 'red', 'declined'],
        'module.platform.module.db.aws_db_instance.this amazon-rds-postgresql': ['12', 'eoss', null],
      });
    });
    it('classifies Azure resources against the catalog', () => {
      expect(tiers()).toMatchObject({
        'azurerm_kubernetes_cluster.aks azure-kubernetes-service': ['1.28', 'red', 'declined'],
        'azurerm_kubernetes_cluster.aks_lts azure-kubernetes-service': ['1.27', 'red', 'enrolled'],
        'azurerm_kubernetes_cluster_node_pool.lts azure-kubernetes-service': ['1.27', 'red', 'enrolled'],
        'azurerm_kubernetes_cluster_node_pool.user azure-kubernetes-service': ['1.28', 'red', 'declined'],
        'azurerm_linux_function_app.fn nodejs': ['18', 'red', null],
        'azurerm_linux_web_app.web python': ['3.9', 'red', null],
        'azurerm_mysql_flexible_server.mysql azure-database-for-mysql': ['8.0', 'eoss', null],
        'azurerm_postgresql_flexible_server.pg azure-database-for-postgresql': ['13', 'red', null],
        'azurerm_postgresql_server.pg_single azure-database-for-postgresql': ['11', 'red', null],
        'azurerm_windows_function_app.fn microsoft-build-of-openjdk': ['17', 'ok', null],
        'azurerm_windows_web_app.web dotnet': ['6', 'red', null],
      });
    });
  });
});
