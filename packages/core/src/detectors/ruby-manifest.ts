import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { lowerBound } from '../ranges.js';

const CONSTRAINT = /^\s*(?:~>|>=|<=|!=|[<>=])?\s*\d[\w.]*\s*$/;

export const rubyManifestDetectors: Detector[] = [{
  id: 'gemfile', globs: ['**/Gemfile'], examples: ['Gemfile'],
  detect(file) {
    const out: Finding[] = [];
    let offset = 0;
    for (const line of file.text.split('\n')) {
      const base = offset;
      offset += line.length + 1;
      const m = /^\s*(?:(ruby)\b|gem\s*\(?\s*(["'])([^"']+)\2)\s*,?\s*\(?/.exec(line);
      if (!m) continue;
      const isRuby = m[1] === 'ruby';
      const args = line.slice(m[0].length).replace(/\s#.*$/, '');
      const strings = [...args.matchAll(/(["'])([^"']*)\1/g)]
        .map((s) => ({ text: s[2]!, at: base + m[0].length + s.index! + 1 }))
        .filter((s) => CONSTRAINT.test(s.text));
      if (strings.length === 0) continue;
      const raw = strings.map((s) => s.text.trim()).join(', ');
      const last = strings[strings.length - 1]!;
      const version = lowerBound(raw, 'ruby');
      const f: Finding = {
        detector: 'gemfile', ecosystem: isRuby ? 'runtime' : 'gem', name: isRuby ? 'ruby' : m[3]!, rawVersion: raw, source: 'range',
        file: file.path, range: rangeAt(file.text, strings[0]!.at, last.at + last.text.length),
        context: isRuby ? `Gemfile ruby ${raw}` : `Gemfile gem ${m[3]} ${raw}`,
      };
      if (isRuby) f.product = 'ruby'; else f.optional = true;
      if (version !== undefined) f.version = version;
      out.push(f);
    }
    return out;
  },
}];
