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
import { githubActionsDetectors } from './github-actions.js';

import { dotnetProjectDetectors } from './dotnet-project.js';
import { mavenDetectors } from './maven.js';
import { gradleDetectors } from './gradle.js';
import { jsLockfileDetectors } from './js-lockfiles.js';
import { pythonLockfileDetectors } from './python-lockfiles.js';
import { rubyLockfileDetectors } from './ruby-lockfile.js';
import { phpLockfileDetectors } from './php-lockfile.js';
import { nugetLockfileDetectors } from './nuget-lockfile.js';
import { terraformDetectors } from './terraform.js';
import { tfstateDetectors } from './tfstate.js';
import { ansibleDetectors } from './ansible.js';
import { serverlessSamDetectors } from './serverless-sam.js';
import { cloudformationDetectors } from './cloudformation.js';
import { bicepArmDetectors } from './bicep-arm.js';
import { helmKustomizeDetectors } from './helm-kustomize.js';
import { wrapperDetectors } from './wrappers.js';
import { langManifestDetectors } from './lang-manifests.js';
import { aiModelDetectors } from './ai-models.js';
import { aiConfigDetectors } from './ai-config.js';
import { cdkDetectors } from './cdk.js';

export * from './types.js';
export { rangeAt, findOnLine } from './util/position.js';

export const allDetectors: Detector[] = [...versionFileDetectors, ...dockerfileDetectors, ...yamlImageDetectors, ...devcontainerDetectors, ...gitlabCiDetectors, ...githubActionsDetectors, ...nodeManifestDetectors, ...pythonManifestDetectors, ...rubyManifestDetectors, ...phpManifestDetectors, ...dotnetProjectDetectors, ...mavenDetectors, ...gradleDetectors, ...jsLockfileDetectors, ...pythonLockfileDetectors, ...rubyLockfileDetectors, ...phpLockfileDetectors, ...nugetLockfileDetectors, ...terraformDetectors, ...tfstateDetectors, ...serverlessSamDetectors, ...cloudformationDetectors, ...ansibleDetectors, ...bicepArmDetectors, ...helmKustomizeDetectors, ...wrapperDetectors, ...langManifestDetectors, ...aiModelDetectors, ...aiConfigDetectors, ...cdkDetectors];
export { DETECTOR_PRODUCTS } from './products.js';
