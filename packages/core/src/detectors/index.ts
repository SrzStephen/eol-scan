import type { Detector } from './types.js';
import { versionFileDetectors } from './version-files.js';
import { dockerfileDetectors } from './dockerfile.js';
import { yamlImageDetectors } from './yaml-images.js';
import { devcontainerDetectors } from './devcontainer.js';
import { gitlabCiDetectors } from './gitlab-ci.js';
import { nodeManifestDetectors } from './node-manifest.js';
import { pythonManifestDetectors } from './python-manifest.js';
import { rubyManifestDetectors } from './ruby-manifest.js';
import { phpManifestDetectors } from './php-manifest.js';

import { dotnetProjectDetectors } from './dotnet-project.js';
import { mavenDetectors } from './maven.js';
import { gradleDetectors } from './gradle.js';
import { jsLockfileDetectors } from './js-lockfiles.js';

export * from './types.js';
export { rangeAt, findOnLine } from './util/position.js';

export const allDetectors: Detector[] = [...versionFileDetectors, ...dockerfileDetectors, ...yamlImageDetectors, ...devcontainerDetectors, ...gitlabCiDetectors, ...nodeManifestDetectors, ...pythonManifestDetectors, ...rubyManifestDetectors, ...phpManifestDetectors, ...dotnetProjectDetectors, ...mavenDetectors, ...gradleDetectors, ...jsLockfileDetectors];
