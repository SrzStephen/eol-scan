import YAML from 'yaml';
import aliasData from '../aliases.json' with { type: 'json' };
import type { Range } from '../types.js';
import type { Detector, Finding } from './types.js';
import { parseYamlDoc, scalarRange } from './util/yaml.js';

const javaVendors: Record<string, string> = aliasData.javaVendors;
const RUNNER_PRODUCT = 'github-actions-runner-images';
const RUNNER = /^(?:(?:ubuntu|windows|macos)-\d|ubuntu-slim$)/;
const MATRIX_REF = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/;

/** action name -> [product, version input] */
const SETUP: Record<string, [string, string]> = {
  'actions/setup-node': ['nodejs', 'node-version'],
  'actions/setup-python': ['python', 'python-version'],
  'actions/setup-go': ['go', 'go-version'],
  'actions/setup-dotnet': ['dotnet', 'dotnet-version'],
  'actions/setup-java': ['eclipse-temurin', 'java-version'],
  'ruby/setup-ruby': ['ruby', 'ruby-version'],
};

interface Val { raw: string; range: Range }

/** A scalar's text as written (numbers keep their source spelling, e.g. 3.10). */
function scalarText(src: string, n: unknown): Val | undefined {
  if (!YAML.isScalar(n) || !n.range) return undefined;
  const v = n.value;
  if (typeof v === 'string') return { raw: v, range: scalarRange(src, n) };
  if (typeof v === 'number') return { raw: src.slice(n.range[0], n.range[1]).trim(), range: scalarRange(src, n) };
  return undefined;
}

/** Candidate values per matrix key: array entries and `include` entries. */
function collectMatrix(src: string, matrix: unknown, into: Map<string, Val[]>): void {
  if (!YAML.isMap(matrix)) return;
  const add = (k: string, v: Val | undefined): void => { if (v) into.set(k, [...(into.get(k) ?? []), v]); };
  for (const p of matrix.items) {
    const key = YAML.isScalar(p.key) ? String(p.key.value) : undefined;
    if (key === undefined) continue;
    if (key === 'include') {
      if (YAML.isSeq(p.value)) for (const e of p.value.items) if (YAML.isMap(e)) {
        for (const ep of e.items) if (YAML.isScalar(ep.key)) add(String(ep.key.value), scalarText(src, ep.value));
      }
    } else if (key !== 'exclude' && YAML.isSeq(p.value)) {
      for (const it of p.value.items) add(key, scalarText(src, it));
    }
  }
}

/** Plain values, or the matrix values a `${{ matrix.key }}` reference expands to. */
function expand(src: string, node: unknown, jobMatrix: Map<string, Val[]>, all: Map<string, Val[]>): Val[] {
  const v = scalarText(src, node);
  if (!v) return [];
  const m = MATRIX_REF.exec(v.raw.trim());
  if (m) return jobMatrix.get(m[1]!) ?? all.get(m[1]!) ?? [];
  return v.raw.includes('${{') ? [] : [v];
}

/** Map a `runs-on` label to the catalog cycle name (arm, xlarge, large and intel variants). */
export function normaliseRunner(label: string): string {
  return label.trim()
    .replace(/^(macos-\d+)-xlarge$/, '$1-arm64')
    .replace(/^(macos-\d+)-(?:large|intel)$/, '$1')
    .replace(/-arm$/, '-arm64');
}

function normalise(raw: string): string | undefined {
  const v = raw.trim().replace(/\.x$/i, '').replace(/\.\*$/, '');
  return /^\d/.test(v) ? v : undefined;
}

const detector: Detector = {
  id: 'github-actions',
  globs: ['**/.github/workflows/*.y?(a)ml'],
  examples: ['.github/workflows/ci.yml', '.github/workflows/release.yaml', 'sub/.github/workflows/ci.yml'],
  detect(file) {
    const src = file.text;
    const out: Finding[] = [];
    const push = (product: string, name: string, v: Val, version: string, context: string): void => {
      out.push({ detector: 'github-actions', ecosystem: 'runtime', name, product, version, rawVersion: v.raw, source: 'ci', file: file.path, range: v.range, context });
    };
    for (const doc of parseYamlDoc(src)) {
      const jobs = YAML.isMap(doc.contents) ? doc.contents.get('jobs', true) : undefined;
      if (!YAML.isMap(jobs)) continue;
      // Matrix references fall back to any matrix in the workflow (reusable/dependent jobs).
      const all = new Map<string, Val[]>();
      for (const j of jobs.items) if (YAML.isMap(j.value)) collectMatrix(src, (j.value.get('strategy', true) as YAML.YAMLMap | undefined)?.get?.('matrix', true), all);
      for (const j of jobs.items) {
        const job = j.value;
        if (!YAML.isMap(job)) continue;
        const id = YAML.isScalar(j.key) ? String(j.key.value) : '?';
        const jobMatrix = new Map<string, Val[]>();
        const strategy = job.get('strategy', true);
        if (YAML.isMap(strategy)) collectMatrix(src, strategy.get('matrix', true), jobMatrix);
        const runsOn = job.get('runs-on', true);
        const targets = YAML.isSeq(runsOn) ? runsOn.items : [runsOn];
        for (const t of targets) {
          for (const v of expand(src, t, jobMatrix, all)) {
            if (RUNNER.test(v.raw)) push(RUNNER_PRODUCT, RUNNER_PRODUCT, v, normaliseRunner(v.raw), `job "${id}" runs-on ${v.raw}`);
          }
        }
        const steps = job.get('steps', true);
        if (!YAML.isSeq(steps)) continue;
        for (const s of steps.items) {
          if (!YAML.isMap(s)) continue;
          const uses = scalarText(src, s.get('uses', true));
          const setup = uses ? SETUP[uses.raw.split('@')[0]!] : undefined;
          const w = s.get('with', true);
          if (!uses || !setup || !YAML.isMap(w)) continue;
          let product = setup[0];
          if (uses.raw.startsWith('actions/setup-java')) {
            const dist = scalarText(src, w.get('distribution', true));
            if (dist) {
              const mapped = javaVendors[dist.raw.trim().toLowerCase()];
              if (!mapped) continue;
              product = mapped;
            }
          }
          for (const v of expand(src, w.get(setup[1], true), jobMatrix, all)) {
            const version = normalise(v.raw);
            if (version !== undefined) push(product, product, v, version, `job "${id}" ${uses.raw.split('@')[0]} ${v.raw}`);
          }
        }
      }
    }
    return out;
  },
};

export const githubActionsDetectors: Detector[] = [detector];
