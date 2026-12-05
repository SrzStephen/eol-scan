// Usage: node scripts/make-catalog-fixture.mjs <out> [--append]
// --append keeps the products already in <out> unchanged (tests pin their dates) and only adds
// KEEP products that are missing from it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const KEEP = new Set(`nodejs python ruby go rust dotnet eclipse-temurin amazon-corretto azul-zulu dotnetfx ubuntu debian alpine-linux postgresql mysql redis nginx angular vue electron nextjs nuxt react django rails laravel symfony spring-boot php terraform aws-lambda amazon-rds-postgresql amazon-rds-mysql amazon-eks github-actions-runner-images macos windows-server
amazon-rds-mariadb amazon-aurora-postgresql amazon-aurora-mysql amazon-documentdb amazon-neptune amazon-elasticache-redis amazon-opensearch amazon-elasticsearch amazon-mq-activemq amazon-mq-rabbitmq amazon-msk amazon-glue amazon-linux amazon-cdk
azure-kubernetes-service azure-database-for-postgresql azure-database-for-mysql microsoft-build-of-openjdk bellsoft-liberica sapmachine ibm-semeru-runtime oracle-jdk graalvm-ce alibaba-dragonwell
claude openai-api-models gitlab gitlab-runner lua julia ghc gleam gradle apache-maven bazel pnpm yarn kotlin scala elixir erlang perl powershell opentofu ansible ansible-core cert-manager argo-cd istio`.split(/\s+/));

const out = process.argv[2];
const append = process.argv.includes('--append');
if (!out) { console.error('usage: make-catalog-fixture.mjs <out> [--append]'); process.exit(2); }
const res = await fetch('https://endoflife.date/api/v1/products/full');
if (!res.ok) { console.error(`HTTP ${res.status}`); process.exit(1); }
const raw = await res.json();
const existing = append && existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined;
const have = new Set((existing?.result ?? []).map((p) => p.name));
const added = raw.result.filter((p) => KEEP.has(p.name) && !have.has(p.name));
const result = [...(existing?.result ?? []), ...added];
const missing = [...KEEP].filter((n) => !result.some((p) => p.name === n));
if (missing.length) console.warn('missing products: ' + missing.join(', '));
const fixture = {
  schema_version: existing?.schema_version ?? raw.schema_version,
  generated_at: existing?.generated_at ?? raw.generated_at,
  total: result.length, result,
};
writeFileSync(out, JSON.stringify(fixture, null, 1) + '\n');
console.log(`wrote ${result.length} products (${added.length} added) to ${out}`);
