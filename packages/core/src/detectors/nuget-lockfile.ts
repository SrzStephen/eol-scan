import { findNodeAtLocation, parseTree, printParseErrorCode, type ParseError } from 'jsonc-parser';
import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';

export const nugetLockfileDetectors: Detector[] = [{
  id: 'nuget-lock', globs: ['**/packages.lock.json'], examples: ['packages.lock.json'],
  detect(file) {
    const errors: ParseError[] = [];
    const root = parseTree(file.text, errors);
    if (errors[0]) throw new Error(`Invalid JSON: ${printParseErrorCode(errors[0].error)}`);
    const deps = root && findNodeAtLocation(root, ['dependencies']);
    if (deps?.type !== 'object') return [];
    const out: Finding[] = [];
    for (const tfm of deps.children ?? []) {
      const tfmName = tfm.children?.[0]?.value;
      const pkgs = tfm.children?.[1];
      if (typeof tfmName !== 'string' || pkgs?.type !== 'object') continue;
      for (const p of pkgs.children ?? []) {
        const name = p.children?.[0]?.value;
        const body = p.children?.[1];
        if (typeof name !== 'string' || !body) continue;
        const type = findNodeAtLocation(body, ['type']);
        const v = findNodeAtLocation(body, ['resolved']);
        if (type?.value !== 'Direct' || v?.type !== 'string' || !/^\d/.test(v.value as string)) continue;
        const version = v.value as string;
        out.push({
          detector: 'nuget-lock', ecosystem: 'nuget', name, rawVersion: version, version, source: 'lock', optional: true,
          file: file.path, range: rangeAt(file.text, v.offset + 1, v.offset + v.length - 1), context: `packages.lock.json ${tfmName} ${name} ${version}`,
        });
      }
    }
    return out;
  },
}];
