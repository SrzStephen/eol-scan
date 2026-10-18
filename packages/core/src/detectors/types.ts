import type { Ecosystem, Range, Source } from '../types.js';

export interface SourceFile { path: string; text: string }
export interface DetectContext { readFile(relPath: string): string | undefined }
export interface Finding {
  detector: string; ecosystem: Ecosystem; name: string; product?: string;
  version?: string; rawVersion: string; source: Source;
  file: string; range: Range; context: string;
  anchor?: { file: string; range: Range };
  optional?: boolean; // drop silently when the product is not tracked (library dependencies)
}
export interface Detector { id: string; globs: string[]; examples: string[]; detect(file: SourceFile, ctx: DetectContext): Finding[] }
