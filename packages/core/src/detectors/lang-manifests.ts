import type { Detector, Finding, SourceFile } from './types.js';
import { rangeAt } from './util/position.js';
import { blank } from './util/java-version.js';
import { lowerBound } from '../ranges.js';

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

function finding(id: string, file: SourceFile, product: string, raw: string, version: string | undefined, start: number,
  source: Finding['source'], context: string): Finding {
  const f: Finding = {
    detector: id, ecosystem: 'runtime', name: product, product, rawVersion: raw, source,
    file: file.path, range: rangeAt(file.text, start, start + raw.length), context,
  };
  if (version !== undefined) f.version = version;
  return f;
}

const sbt: Detector = {
  id: 'sbt', globs: ['**/build.sbt'], examples: ['build.sbt'],
  detect(file) {
    const text = blank(blank(file.text, /\/\*[\s\S]*?\*\//g), /\/\/[^\r\n]*/g);
    return [...text.matchAll(/\bscalaVersion\s*:=\s*"([^"]+)"/g)].map((m) => {
      const v = m[1]!;
      return finding('sbt', file, 'scala', v, /^\d/.test(v) ? v : undefined, m.index + m[0].lastIndexOf(v), 'range', `build.sbt scalaVersion ${v}`);
    });
  },
};

const mix: Detector = {
  id: 'mix-exs', globs: ['**/mix.exs'], examples: ['mix.exs'],
  detect(file) {
    const text = blank(file.text, /#[^\r\n]*/g);
    return [...text.matchAll(/\belixir:\s*"([^"]+)"/g)].map((m) =>
      finding('mix-exs', file, 'elixir', m[1]!, lowerBound(m[1]!, 'ruby'), m.index + m[0].lastIndexOf(m[1]!), 'range', `mix.exs elixir ${m[1]}`));
  },
};

/** Blanks `#` comments (to end of line), keeping every UTF-16 offset, ignoring a `#` inside a single- or double-quoted string. */
function blankPsComments(text: string): string {
  let out = '';
  let quote = '';
  let comment = false;
  for (const ch of text) {
    if (ch === '\n') { quote = ''; comment = false; out += ch; continue; }
    if (comment) { out += ch === '\r' ? ch : ' '.repeat(ch.length); continue; }
    if (quote) { if (ch === quote) quote = ''; out += ch; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#') { comment = true; out += ' '.repeat(ch.length); continue; }
    out += ch;
  }
  return out;
}

const powershell: Detector = {
  id: 'powershell', globs: ['**/*.ps1', '**/*.psm1', '**/*.psd1'], examples: ['build.ps1', 'scripts/mod.psm1', 'mod.psd1'],
  detect(file) {
    const name = baseName(file.path);
    const re = name.endsWith('.psd1') ? /\bPowerShellVersion\s*=\s*(['"])(\d+(?:\.\d+)*)\1/gim : /^\s*#requires\b[^\r\n]*?\s-version\s+(\d+(?:\.\d+)*)/gim;
    const text = name.endsWith('.psd1') ? blankPsComments(file.text) : file.text;
    return [...text.matchAll(re)].map((m) => {
      const v = m[2] ?? m[1]!;
      return finding('powershell', file, 'powershell', v, v, m.index + m[0].lastIndexOf(v),
        'range', name.endsWith('.psd1') ? `${name} PowerShellVersion ${v}` : `${name} #Requires -Version ${v}`);
    });
  },
};

/** `5.010001` is 5.10.1; `v5.30.0` and `5.8.8` are already dotted. */
function perlVersion(raw: string): string | undefined {
  const dotted = /^v?(\d+\.\d+\.\d+)$/.exec(raw);
  if (dotted) return dotted[1];
  const num = /^(\d+)\.(\d{3})(\d{3})?(?:_\d+)?$/.exec(raw);
  if (!num) return undefined;
  return num[3] ? `${num[1]}.${Number(num[2])}.${Number(num[3])}` : `${num[1]}.${Number(num[2])}`;
}

const cpanfile: Detector = {
  id: 'cpanfile', globs: ['**/cpanfile'], examples: ['cpanfile'],
  detect(file) {
    const text = blank(file.text, /#[^\r\n]*/g);
    return [...text.matchAll(/\brequires\s+(['"])perl\1\s*(?:,|=>)\s*(['"])([^'"]+)\2/g)].map((m) =>
      finding('cpanfile', file, 'perl', m[3]!, perlVersion(m[3]!), m.index + m[0].lastIndexOf(m[3]!), 'range', `cpanfile requires 'perl' ${m[3]}`));
  },
};

export const langManifestDetectors: Detector[] = [sbt, mix, powershell, cpanfile];
