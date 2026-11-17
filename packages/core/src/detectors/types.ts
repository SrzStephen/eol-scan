import type { Ecosystem, ExtendedSupport, Range, Source } from '../types.js';

export interface SourceFile { path: string; text: string }
export interface DetectContext {
  readFile(relPath: string): string | undefined;
  /** File names (not paths) directly inside a root-relative directory ('' is the root). */
  listDir?(relDir: string): string[];
  /** Reports a non-fatal problem in `file` (a root-relative path) as a scan warning. */
  warn?(file: string, message: string): void;
}
export interface Finding {
  detector: string; ecosystem: Ecosystem; name: string; product?: string;
  version?: string; rawVersion: string; source: Source;
  file: string; range: Range; context: string;
  anchor?: { file: string; range: Range };
  optional?: boolean; // drop silently when the product is not tracked (library dependencies)
  /** Whether the resource takes paid extended support; `declined` makes end of standard support red. */
  extendedSupport?: ExtendedSupport;
  /** Where `extendedSupport` came from, e.g. `upgrade_policy.support_type = STANDARD`. */
  extendedSupportReason?: string;
}
export interface Detector {
  id: string; globs: string[]; examples: string[];
  /**
   * Source-code scanners: collection skips `build/` directories, `*.min.*` files and files over 1 MB for them.
   * `ai-source` scanners are also turned off by `[ai] source_scan = false`.
   */
  scope?: 'source' | 'ai-source';
  detect(file: SourceFile, ctx: DetectContext): Finding[];
}
