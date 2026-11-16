import YAML from 'yaml';
import type { Range } from '../types.js';
import type { DetectContext, Detector, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { parseYamlDoc, scalarRange, walkPairs } from './util/yaml.js';

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

export const text = (n: unknown): string | undefined =>
  YAML.isScalar(n) && n.value !== null && n.value !== undefined && typeof n.value !== 'object'
    ? (typeof n.value === 'number' && typeof n.source === 'string' ? n.source : String(n.value))
    : undefined;

function envMap(src: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of (src ?? '').split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const e = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (e) m.set(e[1]!, e[2]!.replace(/^(["'])(.*)\1$/, '$2'));
  }
  return m;
}

export function substitute(ref: string, env: Map<string, string>): string {
  return ref.replace(/\$\{(\w+)(?:(:?-)([^}]*))?\}|\$(\w+)/g, (m, braced: string | undefined, op: string | undefined, dflt: string | undefined, bare: string | undefined) => {
    const v = env.get(braced ?? bare ?? '');
    if (v !== undefined && !(op === ':-' && v === '')) return v;
    return dflt ?? m;
  });
}

/** imageFindings, but an image with an unresolved variable in its tag keeps its name with no version. */
function refFindings(ref: string, at: { file: string; range: Range }, prefix: string, detector: string): Finding[] {
  const found = imageFindings(ref, at, prefix, detector);
  if (found.length || !ref.includes('$')) return found;
  const image = ref.split(/[:@]/)[0]!;
  if (!image || image.includes('$')) return [];
  return [{ detector, ecosystem: 'docker', name: image, rawVersion: ref.slice(image.length + 1), source: 'image', file: at.file, range: at.range, context: `${prefix} ${ref}` }];
}

const compose: Detector = {
  id: 'compose',
  globs: ['**/*compose*.yml', '**/*compose*.yaml'],
  examples: ['docker-compose.yml', 'compose.yaml', 'deploy/docker-compose.prod.yml'],
  detect(file, ctx) {
    const env = envMap(ctx.readFile(`${dirOf(file.path)}.env`));
    const out: Finding[] = [];
    for (const doc of parseYamlDoc(file.text)) {
      walkPairs(doc, (path, value) => {
        if (path.length !== 3 || path[0] !== 'services' || path[2] !== 'image') return;
        const raw = text(value);
        if (raw === undefined || !YAML.isScalar(value)) return;
        const resolved = substitute(raw, env);
        out.push(...refFindings(resolved, { file: file.path, range: scalarRange(file.text, value) }, `${base(file.path)} image`, 'compose'));
      });
    }
    return out;
  },
};

/** True when the file sits in a Helm chart's templates/ directory (a sibling of Chart.yaml): those are Go templates, not YAML. */
function inChartTemplates(path: string, ctx: DetectContext): boolean {
  const segs = path.split('/');
  for (let i = segs.length - 2; i >= 1; i--) {
    if (segs[i] !== 'templates') continue;
    const chartDir = segs.slice(0, i).join('/');
    if (ctx.readFile(chartDir ? `${chartDir}/Chart.yaml` : 'Chart.yaml') !== undefined) return true;
  }
  return false;
}

const yamlImages: Detector = {
  id: 'yaml-images',
  globs: ['**/values*.y?(a)ml', '**/{k8s,kubernetes,manifests,deploy,charts,helm}/**/*.y?(a)ml'],
  examples: ['values.yaml', 'charts/app/values-prod.yml', 'k8s/app.yaml', 'deploy/svc.yml'],
  detect(file, ctx) {
    // Compose files are owned by the compose detector, wherever they live.
    if (/compose.*\.ya?ml$/.test(base(file.path))) return [];
    // GitLab pipelines are owned by the gitlab-ci detector.
    if (/^\.gitlab-ci\.ya?ml$/.test(base(file.path))) return [];
    if (inChartTemplates(file.path, ctx)) return [];
    const out: Finding[] = [];
    const prefix = `${base(file.path)} image`;
    for (const doc of parseYamlDoc(file.text)) {
      walkPairs(doc, (path, value) => {
        if (YAML.isMap(value)) {
          // Helm: repository + tag siblings, anchored on the tag.
          const repo = text(value.get('repository', true));
          const tagNode = value.get('tag', true);
          const tag = text(tagNode);
          if (repo && tag && !repo.includes('{{') && !tag.includes('{{') && YAML.isScalar(tagNode)) {
            out.push(...refFindings(`${repo}:${tag}`, { file: file.path, range: scalarRange(file.text, tagNode) }, prefix, 'yaml-images'));
          }
          return;
        }
        if (path[path.length - 1] !== 'image' || !YAML.isScalar(value)) return;
        const raw = text(value);
        if (raw && !raw.includes('{{')) out.push(...refFindings(raw, { file: file.path, range: scalarRange(file.text, value) }, prefix, 'yaml-images'));
      });
    }
    return out;
  },
};

export const yamlImageDetectors: Detector[] = [compose, yamlImages];
