// Usage: node scripts/make-catalog-fixture.mjs <out>
import { writeFileSync } from 'node:fs';

const KEEP = new Set(`nodejs python ruby go rust dotnet eclipse-temurin amazon-corretto azul-zulu dotnetfx ubuntu debian alpine-linux postgresql mysql redis nginx angular vue electron nextjs nuxt react django rails laravel symfony spring-boot php terraform aws-lambda amazon-rds-postgresql amazon-rds-mysql amazon-eks github-actions-runner-images macos windows-server`.split(/\s+/));

const out = process.argv[2];
if (!out) { console.error('usage: make-catalog-fixture.mjs <out>'); process.exit(2); }
const res = await fetch('https://endoflife.date/api/v1/products/full');
if (!res.ok) { console.error(`HTTP ${res.status}`); process.exit(1); }
const raw = await res.json();
const result = raw.result.filter((p) => KEEP.has(p.name));
const missing = [...KEEP].filter((n) => !result.some((p) => p.name === n));
if (missing.length) console.warn('missing products: ' + missing.join(', '));
const fixture = { schema_version: raw.schema_version, generated_at: raw.generated_at, total: result.length, result };
writeFileSync(out, JSON.stringify(fixture, null, 1) + '\n');
console.log(`wrote ${result.length} products to ${out}`);
