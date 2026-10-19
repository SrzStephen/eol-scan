import type { Detector, Finding } from './types.js';
import { anchorInManifest } from './util/manifest-anchor.js';
import { findOnLine } from './util/position.js';

const dirOf = (file: string): string => { const i = file.lastIndexOf('/'); return i < 0 ? '' : file.slice(0, i); };

export const rubyLockfileDetectors: Detector[] = [{
  id: 'gemfile-lock', globs: ['**/Gemfile.lock'], examples: ['Gemfile.lock'],
  detect(file, ctx) {
    const dir = dirOf(file.path);
    const manifest = dir ? `${dir}/Gemfile` : 'Gemfile';
    const lines = file.text.split('\n').map((l) => l.replace(/\r$/, ''));
    const out: Finding[] = [];
    let inSpecs = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (/^\S/.test(l)) {
        inSpecs = false;
        if (l.trim() === 'RUBY VERSION') {
          const m = /^\s+ruby (\d+\.\d+\.\d+)/.exec(lines[i + 1] ?? '');
          const range = m && findOnLine(file.text, i + 1, m[1]!);
          if (m && range) {
            out.push({
              detector: 'gemfile-lock', ecosystem: 'runtime', name: 'ruby', product: 'ruby', rawVersion: m[1]!, version: m[1]!, source: 'lock',
              file: file.path, range, context: `Gemfile.lock RUBY VERSION ${m[1]}`,
            });
          }
        }
        continue;
      }
      if (/^ {2}specs:\s*$/.test(l)) { inSpecs = true; continue; }
      if (!inSpecs) continue;
      const m = /^ {4}(\S+) \((\d[^)\s]*)\)\s*$/.exec(l);
      if (!m) continue;
      const version = m[2]!.split('-')[0]!;
      const range = findOnLine(file.text, i, version, 4 + m[1]!.length);
      if (!range) continue;
      const f: Finding = {
        detector: 'gemfile-lock', ecosystem: 'gem', name: m[1]!, rawVersion: m[2]!, version, source: 'lock', optional: true,
        file: file.path, range, context: `Gemfile.lock ${m[1]} ${m[2]}`,
      };
      const anchor = anchorInManifest(ctx, manifest, m[1]!, 'gemfile');
      if (anchor) f.anchor = { file: manifest, range: anchor };
      out.push(f);
    }
    return out;
  },
}];
