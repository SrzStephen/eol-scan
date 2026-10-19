import type { Detector } from './types.js';
import { versionFileDetectors } from './version-files.js';
import { dockerfileDetectors } from './dockerfile.js';
import { yamlImageDetectors } from './yaml-images.js';
import { devcontainerDetectors } from './devcontainer.js';
import { gitlabCiDetectors } from './gitlab-ci.js';

export * from './types.js';
export { rangeAt, findOnLine } from './util/position.js';

export const allDetectors: Detector[] = [...versionFileDetectors, ...dockerfileDetectors, ...yamlImageDetectors, ...devcontainerDetectors, ...gitlabCiDetectors];
