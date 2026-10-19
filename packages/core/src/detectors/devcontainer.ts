import { findNodeAtLocation, parseTree, printParseErrorCode, type ParseError } from 'jsonc-parser';
import type { Detector, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { rangeAt } from './util/position.js';

const devcontainer: Detector = {
  id: 'devcontainer',
  globs: ['**/.devcontainer/devcontainer.json', '**/.devcontainer.json', '**/.devcontainer/*/devcontainer.json'],
  examples: ['.devcontainer/devcontainer.json', '.devcontainer.json', 'app/.devcontainer/python/devcontainer.json'],
  detect(file): Finding[] {
    const errors: ParseError[] = [];
    const tree = parseTree(file.text, errors, { allowTrailingComma: true });
    if (errors[0]) throw new Error(`Invalid devcontainer JSON: ${printParseErrorCode(errors[0].error)}`);
    if (!tree) return [];
    const node = findNodeAtLocation(tree, ['image']);
    if (!node || node.type !== 'string' || typeof node.value !== 'string') return [];
    const range = rangeAt(file.text, node.offset + 1, node.offset + node.length - 1);
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    return imageFindings(node.value, { file: file.path, range }, `${name} image`, 'devcontainer');
  },
};

export const devcontainerDetectors: Detector[] = [devcontainer];
