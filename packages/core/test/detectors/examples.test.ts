import picomatch from 'picomatch';
import { expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

it.each(allDetectors.map(d => [d.id, d] as const))('%s examples match its own globs', (_id, d) => {
  expect(d.examples.length).toBeGreaterThan(0);
  for (const e of d.examples) expect(picomatch.isMatch(e, d.globs, { dot: true })).toBe(true);
});
