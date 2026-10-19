import { findNodeAtLocation, parseTree, printParseErrorCode, type ParseError } from 'jsonc-parser';
import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';

export const phpLockfileDetectors: Detector[] = [{
  id: 'composer-lock', globs: ['**/composer.lock'], examples: ['composer.lock'],
  detect(file) {
    const errors: ParseError[] = [];
    const root = parseTree(file.text, errors);
    if (errors[0]) throw new Error(`Invalid JSON: ${printParseErrorCode(errors[0].error)}`);
    const pkgs = root && findNodeAtLocation(root, ['packages']);
    if (pkgs?.type !== 'array') return [];
    const out: Finding[] = [];
    for (const p of pkgs.children ?? []) {
      const name = findNodeAtLocation(p, ['name']);
      const v = findNodeAtLocation(p, ['version']);
      if (name?.type !== 'string' || v?.type !== 'string') continue;
      const raw = v.value as string;
      const version = raw.replace(/^v/i, '');
      if (!/^\d/.test(version)) continue; // dev-main and other branch aliases
      const start = v.offset + 1 + (raw.length - version.length);
      out.push({
        detector: 'composer-lock', ecosystem: 'composer', name: name.value as string, rawVersion: raw, version, source: 'lock', optional: true,
        file: file.path, range: rangeAt(file.text, start, v.offset + v.length - 1), context: `composer.lock ${name.value} ${raw}`,
      });
    }
    return out;
  },
}];
