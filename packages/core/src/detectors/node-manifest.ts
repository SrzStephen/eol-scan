import type { Detector, Finding } from './types.js';
import { jsonEntries, rangeFinding } from './util/json-deps.js';

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
// workspace:, file:, link:, git+, http(s):, npm: aliases, and user/repo or ./path specifiers are not version ranges.
const NOT_A_RANGE = /^(?:[a-z][a-z0-9+.-]*:|\.{1,2}\/|~\/|[^@\s]+\/[^@\s]+$)/i;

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
    return out;
  },
}];
