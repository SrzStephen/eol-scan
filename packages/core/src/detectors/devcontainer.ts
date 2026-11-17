import aliasData from '../aliases.json' with { type: 'json' };
import { findNodeAtLocation, parseTree, printParseErrorCode, type Node, type ParseError } from 'jsonc-parser';
import type { Detector, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { rangeAt } from './util/position.js';

const featureProducts: Record<string, string> = aliasData.devcontainerFeatures;
const javaVendors: Record<string, string> = aliasData.javaVendors;

/** `features` entries whose name maps to a runtime product and that pin a numeric version. */
function featureFindings(tree: Node, file: string, text: string): Finding[] {
  const features = findNodeAtLocation(tree, ['features']);
  if (!features || features.type !== 'object') return [];
  const out: Finding[] = [];
  for (const prop of features.children ?? []) {
    const [keyNode, val] = prop.children ?? [];
    if (!keyNode || !val || typeof keyNode.value !== 'string') continue;
    const id = keyNode.value;
    const name = /([^/:]+)(?::[^/]*)?$/.exec(id)?.[1];
    let product = name ? featureProducts[name] : undefined;
    if (!product) continue;
    let ver: Node | undefined;
    if (val.type === 'string' || val.type === 'number') ver = val;
    else if (val.type === 'object') {
      ver = findNodeAtLocation(val, ['version']);
      const distro = findNodeAtLocation(val, ['jdkDistro'])?.value;
      if (name === 'java' && typeof distro === 'string' && distro !== '') {
        // An unknown vendor is not Microsoft's build: skip rather than guess.
        if (!javaVendors[distro]) continue;
        product = javaVendors[distro];
      }
    }
    if (!ver || (ver.type !== 'string' && ver.type !== 'number')) continue;
    const raw = String(ver.value);
    if (!/^\d+(\.\d+)*$/.test(raw)) continue; // latest, lts, os-provided, ...
    const range = ver.type === 'string' ? rangeAt(text, ver.offset + 1, ver.offset + ver.length - 1) : rangeAt(text, ver.offset, ver.offset + ver.length);
    out.push({
      detector: 'devcontainer', ecosystem: 'runtime', name: product, product, version: raw, rawVersion: raw, source: 'iac',
      file, range, context: `devcontainer feature ${id.replace(/:[^/:]*$/, '')} version ${raw}`,
    });
  }
  return out;
}

const devcontainer: Detector = {
  id: 'devcontainer',
  globs: ['**/.devcontainer/devcontainer.json', '**/.devcontainer.json', '**/.devcontainer/*/devcontainer.json'],
  examples: ['.devcontainer/devcontainer.json', '.devcontainer.json', 'app/.devcontainer/python/devcontainer.json'],
  detect(file): Finding[] {
    const errors: ParseError[] = [];
    const tree = parseTree(file.text, errors, { allowTrailingComma: true });
    if (errors[0]) throw new Error(`Invalid devcontainer JSON: ${printParseErrorCode(errors[0].error)}`);
    if (!tree) return [];
    const features = featureFindings(tree, file.path, file.text);
    const node = findNodeAtLocation(tree, ['image']);
    if (!node || node.type !== 'string' || typeof node.value !== 'string') return features;
    const range = rangeAt(file.text, node.offset + 1, node.offset + node.length - 1);
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    return [...imageFindings(node.value, { file: file.path, range }, `${name} image`, 'devcontainer'), ...features];
  },
};

export const devcontainerDetectors: Detector[] = [devcontainer];
