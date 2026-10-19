import { XMLValidator } from 'fast-xml-parser';
import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { blank, javaFinding } from './util/java-version.js';

const JAVA_PROPS = ['java.version', 'maven.compiler.release', 'maven.compiler.source'];

export const mavenDetectors: Detector[] = [{
  id: 'maven', globs: ['**/pom.xml'], examples: ['pom.xml'],
  detect(file) {
    const valid = XMLValidator.validate(file.text);
    if (valid !== true) throw new Error(`Invalid XML: ${valid.err.msg}`);
    const text = blank(file.text, /<!--[\s\S]*?-->/g);
    const out: Finding[] = [];
    const parent = /<parent>([\s\S]*?)<\/parent>/.exec(text);
    if (parent) {
      const body = parent[1];
      const bodyStart = parent.index + '<parent>'.length;
      const tag = (name: string) => new RegExp(`<${name}>\\s*([^<\\s]+)\\s*</${name}>`).exec(body);
      const g = tag('groupId'), a = tag('artifactId'), v = tag('version');
      if (g?.[1] === 'org.springframework.boot' && a && v && /^\d/.test(v[1])) {
        const start = bodyStart + v.index + v[0].indexOf(v[1]);
        out.push({
          detector: 'maven', ecosystem: 'maven', name: `${g[1]}/${a[1]}`, rawVersion: v[1], version: v[1], source: 'lock',
          file: file.path, range: rangeAt(file.text, start, start + v[1].length), context: `pom.xml parent ${g[1]}:${a[1]}:${v[1]}`,
        });
      }
    }
    const props: Finding[] = [];
    for (const p of JAVA_PROPS) {
      const esc = p.replace(/\./g, '\\.');
      for (const m of text.matchAll(new RegExp(`<${esc}>\\s*([^<\\s]+)\\s*</${esc}>`, 'g'))) {
        props.push(javaFinding('maven', file, m[1], m.index + m[0].indexOf(m[1]), `pom.xml ${p} ${m[1]}`));
      }
    }
    props.sort((x, y) => x.range.start.line - y.range.start.line || x.range.start.character - y.range.start.character);
    return [...out, ...props];
  },
}];
