/**
 * Every endoflife.date product id hard-coded in the detectors. Kept import-free so
 * scripts/check-aliases.mjs can load it directly with Node's type stripping. Hand-maintained;
 * packages/core/test/check-aliases.test.ts fails if a detector source uses a catalog
 * product id that is missing here. The nightly alias check verifies they still exist.
 */
export const DETECTOR_PRODUCTS: string[] = [
  'nodejs', 'python', 'ruby', 'go', 'rust', 'dotnet', 'dotnetfx', 'eclipse-temurin', 'amazon-corretto', 'azul-zulu',
  'debian', 'ubuntu', 'alpine-linux', 'terraform', 'aws-lambda', 'amazon-rds-postgresql', 'amazon-rds-mysql',
  'amazon-eks', 'github-actions-runner-images', 'php', 'gradle', 'opentofu',
  // IaC resource table (src/iac/resources.json)
  'amazon-rds-mariadb', 'amazon-aurora-postgresql', 'amazon-aurora-mysql', 'amazon-documentdb', 'amazon-neptune',
  'amazon-elasticache-redis', 'amazon-opensearch', 'amazon-elasticsearch', 'amazon-mq-activemq', 'amazon-mq-rabbitmq',
  'amazon-msk', 'amazon-glue', 'amazon-linux', 'azure-kubernetes-service', 'azure-database-for-postgresql',
  'azure-database-for-mysql', 'microsoft-build-of-openjdk',
  'ansible', 'ansible-core',
  'cert-manager', 'istio',
  'kotlin', 'scala', 'elixir', 'erlang', 'perl', 'powershell', 'apache-maven', 'bazel', 'pnpm', 'yarn',
  'bellsoft-liberica', 'sapmachine', 'ibm-semeru-runtime', 'oracle-jdk', 'graalvm-ce', 'alibaba-dragonwell', 'gitlab', 'gitlab-runner',
  // AI model detection resolves ids through the catalog's llm index (products tagged `llm`)
  'claude', 'openai-api-models',
];
