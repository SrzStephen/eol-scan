import type { Detector } from './types.js';
import { versionFileDetectors } from './version-files.js';
import { dockerfileDetectors } from './dockerfile.js';

export * from './types.js';
export { rangeAt, findOnLine } from './util/position.js';

export const allDetectors: Detector[] = [...versionFileDetectors, ...dockerfileDetectors];
