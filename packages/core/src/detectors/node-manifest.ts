import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import type { Detector, Finding, SourceFile } from './types.js';
import { rangeAt } from './util/position.js';
import { jsonEntries, rangeFinding } from './util/json-deps.js';

const DEP_SECTIONS = ['dependencies', 'devDependencies'];
// workspace:, file:, link:, git+, http(s):, npm: aliases, and user/repo or ./path specifiers are not version ranges.
const NOT_A_RANGE = /^(?:[a-z][a-z0-9+.-]*:|\.{1,2}\/|~\/|[^@\s]+\/[^@\s]+$)/i;

const PM_PRODUCT: Record<string, string> = { pnpm: 'pnpm', yarn: 'yarn' };

/** `"packageManager": "pnpm@8.15.0"` (a corepack pin, optionally with a `+sha` suffix). */
function packageManager(file: SourceFile): Finding[] {
  const root = parseTree(file.text);
  const node = root && findNodeAtLocation(root, ['packageManager']);
  if (!node || node.type !== 'string') return [];
  const value = node.value as string;
  const m = /^(pnpm|yarn)@(\d+(?:\.\d+)*(?:-[\w.]+)?)(?:\+.*)?$/.exec(value);
  if (!m) return [];
  const product = PM_PRODUCT[m[1]!]!;
  const start = node.offset + 1 + m[1]!.length + 1;
  return [{
    detector: 'package-json', ecosystem: 'runtime', name: product, product, version: m[2]!, rawVersion: m[2]!, source: 'versionfile', // an exact pin, not a range
    file: file.path, range: rangeAt(file.text, start, start + m[2]!.length), context: `package.json packageManager ${value}`,
  }];
}

export const nodeManifestDetectors: Detector[] = [{
  id: 'package-json', globs: ['**/package.json'], examples: ['package.json'],
  detect(file) {
    const out: Finding[] = [];
    for (const e of jsonEntries(file.text, ['engines', ...DEP_SECTIONS])) {
      if (e.section === 'engines') {
        if (e.name === 'node') out.push(rangeFinding('package-json', file, e, 'npm', { ecosystem: 'runtime', product: 'nodejs', name: 'node' }, 'package.json'));
      } else if (!NOT_A_RANGE.test(e.raw.trim())) {
        out.push(rangeFinding('package-json', file, e, 'npm', { ecosystem: 'npm' }, 'package.json'));
      }
    }
    out.push(...packageManager(file));
    return out;
  },
}];
