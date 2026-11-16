import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { firstToken } from './version-files.js';

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** `distributionUrl=...` line of a wrapper .properties file; `pick` extracts the version from the url. */
function wrapperProperties(id: string, glob: string, example: string, product: string, pick: RegExp): Detector {
  return {
    id, globs: [glob], examples: [example],
    detect(file) {
      const out: Finding[] = [];
      let start = 0;
      for (const line of file.text.split('\n')) {
        const m = /^\s*distributionUrl\s*[=:]\s*(\S+)/.exec(line);
        const v = m && pick.exec(m[1]!);
        if (m && v) {
          const at = start + line.indexOf(m[1]!) + v.index + v[0].lastIndexOf(v[1]!);
          out.push({
            detector: id, ecosystem: 'runtime', name: product, product, version: v[1]!, rawVersion: v[1]!, source: 'versionfile',
            file: file.path, range: rangeAt(file.text, at, at + v[1]!.length), context: `${baseName(file.path)} ${product === 'apache-maven' ? 'maven' : product} ${v[1]}`,
          });
        }
        start += line.length + 1;
      }
      return out;
    },
  };
}

const stripV = (t: string): string | undefined => (/^v?\d/.test(t) ? t.replace(/^v/, '') : undefined);

export const wrapperDetectors: Detector[] = [
  wrapperProperties('gradle-wrapper', '**/gradle/wrapper/gradle-wrapper.properties', 'gradle/wrapper/gradle-wrapper.properties', 'gradle', /gradle-(\d+(?:\.\d+)*(?:-(?:rc|milestone)-\d+)?)-(?:bin|all)\.zip/),
  wrapperProperties('maven-wrapper', '**/.mvn/wrapper/maven-wrapper.properties', '.mvn/wrapper/maven-wrapper.properties', 'apache-maven', /apache-maven-(\d+(?:\.\d+)*(?:-[A-Za-z]+-?\d+)?)-bin\.(?:zip|tar\.gz)/),
  firstToken('bazelversion', ['.bazelversion'], 'bazel', (t) => (/^\d/.test(t) ? t : undefined)),
  firstToken('terraform-version', ['.terraform-version'], 'terraform', stripV),
  // The terraform detector only checks that .opentofu-version exists (to label required_version as OpenTofu); it never reports it.
  firstToken('opentofu-version', ['.opentofu-version'], 'opentofu', stripV),
];
