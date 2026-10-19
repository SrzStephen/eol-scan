import type { Detector, Finding } from './types.js';
import { jsonEntries, rangeFinding } from './util/json-deps.js';

export const phpManifestDetectors: Detector[] = [{
  id: 'composer-json', globs: ['**/composer.json'], examples: ['composer.json'],
  detect(file) {
    const out: Finding[] = [];
    for (const e of jsonEntries(file.text, ['require', 'require-dev'])) {
      if (e.name === 'php') out.push(rangeFinding('composer-json', file, e, 'composer', { ecosystem: 'runtime', product: 'php' }, 'composer.json'));
      else if (e.name.includes('/') && !/^dev-/.test(e.raw.trim())) out.push(rangeFinding('composer-json', file, e, 'composer', { ecosystem: 'composer' }, 'composer.json'));
    }
    return out;
  },
}];
