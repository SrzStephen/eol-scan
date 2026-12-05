import type { Range } from '../types.js';
import type { Finding } from './types.js';

export interface ImageRef {
  image: string; tag?: string; digest?: string; version?: string;
  osCodename?: string; osProduct?: string; osVersion?: string;
}

const CODENAMES: Record<string, string> = {
  bookworm: 'debian', bullseye: 'debian', buster: 'debian', trixie: 'debian',
  jammy: 'ubuntu', noble: 'ubuntu', focal: 'ubuntu',
};
const NAMED_VERSIONS = new Set(['lts', 'latest', 'stable']);
// `v17.3.0`, `alpine-v17.3.0`, `jdk-21-glibc`, `open-17-jdk`: a version after a known descriptor prefix.
const PREFIXED = /^(?:(?:alpine|jdk|jre|open|certified)-)*v?(\d+(?:\.\d+)*)/;
const JDK = /(?:^|-)(eclipse-temurin|temurin|corretto)-(\d+(?:\.\d+)*)(?=-|$)/;
const JDK_PRODUCT: Record<string, string> = { 'eclipse-temurin': 'eclipse-temurin', temurin: 'eclipse-temurin', corretto: 'amazon-corretto' };

/** Parses an image reference. Undefined for `scratch` and references with unresolved variables. */
export function parseImageRef(ref: string): ImageRef | undefined {
  if (ref === 'scratch' || ref.includes('$')) return undefined;
  let rest = ref;
  let digest: string | undefined;
  const at = rest.indexOf('@');
  if (at !== -1) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  const colon = rest.lastIndexOf(':');
  let image = rest;
  let tag: string | undefined;
  if (colon > rest.lastIndexOf('/')) { image = rest.slice(0, colon); tag = rest.slice(colon + 1); }
  if (!image) return undefined;

  const out: ImageRef = { image };
  if (tag !== undefined) out.tag = tag;
  if (digest !== undefined) out.digest = digest;
  if (tag === undefined || tag === '') {
    out.version = 'latest';
    return out;
  }
  const segs = tag.split('-');
  const first = segs[0]!;
  const numeric = /^\d+(\.\d+)*/.exec(tag);
  if (numeric) out.version = numeric[0];
  else if (PREFIXED.test(tag)) out.version = PREFIXED.exec(tag)![1];
  else if (NAMED_VERSIONS.has(tag) || CODENAMES[tag]) out.version = tag;
  else out.version = first;

  // No base-OS finding when the image is the OS itself (ubuntu:jammy, debian:bookworm-slim).
  for (const s of segs) {
    const lower = s.toLowerCase();
    const alpine = /^alpine(\d+\.\d+)$/.exec(lower);
    if (CODENAMES[lower] && CODENAMES[lower] !== image.slice(image.lastIndexOf('/') + 1)) {
      out.osCodename = lower; out.osProduct = CODENAMES[lower]; out.osVersion = lower; break;
    }
    if (alpine) { out.osCodename = lower; out.osProduct = 'alpine-linux'; out.osVersion = alpine[1]; break; }
  }
  return out;
}

/** Findings for an image reference: the image itself plus derived OS and JDK findings. */
export function imageFindings(ref: string, at: { file: string; range: Range }, contextPrefix: string, detector: string): Finding[] {
  const p = parseImageRef(ref);
  if (!p) return [];
  const context = `${contextPrefix} ${ref}`;
  const base = { detector, source: 'image' as const, file: at.file, range: at.range, context };
  const derived: Finding[] = [];
  if (p.osProduct && p.osVersion) {
    derived.push({ ...base, ecosystem: 'runtime', name: p.osProduct, product: p.osProduct, version: p.osVersion, rawVersion: p.osCodename ?? p.osVersion });
  }
  const jdk = p.tag ? JDK.exec(p.tag) : null;
  if (jdk) {
    const product = JDK_PRODUCT[jdk[1]!]!;
    derived.push({ ...base, ecosystem: 'runtime', name: product, product, version: jdk[2]!, rawVersion: jdk[0].replace(/^-/, '') });
  }
  const main: Finding = { ...base, ecosystem: 'docker', name: p.image, rawVersion: p.tag ?? 'latest' };
  if (p.version !== undefined) main.version = p.version;
  if (derived.length) main.optional = true;
  return [main, ...derived];
}
