import type { Finding, SourceFile } from '../types.js';
import { rangeAt } from './position.js';

/** `1.8` / `1_8` → `8`, `17` → `17`; anything else (property references, ranges) is not a version. */
export function normalizeJavaVersion(raw: string): string | undefined {
  const m = /^(?:1[._])?(\d+)$/.exec(raw.trim());
  return m ? m[1] : undefined;
}

/** `raw` is the token exactly as written in the file, starting at offset `start`. */
export function javaFinding(detector: string, file: SourceFile, raw: string, start: number, context: string): Finding {
  const f: Finding = {
    detector, ecosystem: 'runtime', name: 'java', product: 'eclipse-temurin', rawVersion: raw, source: 'range', file: file.path,
    range: rangeAt(file.text, start, start + raw.length), context,
  };
  const version = normalizeJavaVersion(raw);
  if (version !== undefined) f.version = version;
  return f;
}

/** Replace the characters of every match with spaces, keeping offsets stable. */
export function blank(text: string, re: RegExp): string {
  return text.replace(re, (m) => m.replace(/[^\r\n]/g, ' '));
}
