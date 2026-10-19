import { XMLValidator } from 'fast-xml-parser';
import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { blank } from './util/java-version.js';

function mapTfm(tfm: string): { product: string; version: string } | undefined {
  let m = /^net(\d+)\.(\d+)(?:-.*)?$/.exec(tfm);
  if (m) return { product: 'dotnet', version: `${m[1]}.${m[2]}` };
  m = /^netcoreapp(\d+)\.(\d+)$/.exec(tfm);
  if (m) return { product: 'dotnet', version: `${m[1]}.${m[2]}` };
  m = /^net(4\d{1,2})$/.exec(tfm);
  if (m) return { product: 'dotnetfx', version: `4.${m[1].slice(1).split('').join('.')}` };
  return undefined; // netstandard, older frameworks, property references
}

export const dotnetProjectDetectors: Detector[] = [{
  id: 'dotnet-project',
  globs: ['**/*.csproj', '**/*.fsproj', '**/*.vbproj', '**/Directory.Build.props'],
  examples: ['App.csproj', 'App.fsproj', 'App.vbproj', 'Directory.Build.props'],
  detect(file) {
    const valid = XMLValidator.validate(file.text);
    if (valid !== true) throw new Error(`Invalid XML: ${valid.err.msg}`);
    const text = blank(file.text, /<!--[\s\S]*?-->/g);
    const out: Finding[] = [];
    for (const el of text.matchAll(/<(TargetFrameworks?)>([^<]*)<\/\1>/g)) {
      const base = el.index + el[1].length + 2;
      let off = 0;
      for (const part of el[2].split(';')) {
        const tfm = part.trim();
        const mapped = tfm ? mapTfm(tfm) : undefined;
        if (mapped) {
          const start = base + off + part.indexOf(tfm);
          out.push({
            detector: 'dotnet-project', ecosystem: 'runtime', name: mapped.product, product: mapped.product, version: mapped.version,
            rawVersion: tfm, source: 'range', file: file.path, range: rangeAt(file.text, start, start + tfm.length),
            context: `${file.path} ${el[1]} ${tfm}`,
          });
        }
        off += part.length + 1;
      }
    }
    return out;
  },
}];
