// Shared shapes, formerly in packages/core/src/types.ts (the TypeScript engine is gone: the scanner is
// Rust, crates/eol-core). They mirror the serde shapes the WASM server emits and the catalog file
// served by endoflife.date.
export type Tier = 'red' | 'yellow' | 'orange' | 'ok' | 'unknown';
export type Severity = 'error' | 'warning' | 'information' | 'hint';
export type Source = 'lock' | 'versionfile' | 'range' | 'image' | 'ci' | 'iac';
export type Ecosystem = 'runtime' | 'docker' | 'npm' | 'pypi' | 'gem' | 'composer' | 'maven' | 'nuget' | 'golang';
export interface Position { line: number; character: number }
export interface Range { start: Position; end: Position }
export interface Release {
  name: string; codename: string | null; label: string; releaseDate: string;
  isLts: boolean; isEol: boolean; eolFrom: string | null;
  isEoas?: boolean; eoasFrom?: string | null; isMaintained: boolean;
  latest: { name: string; date: string; link: string | null } | null;
}
export interface Product {
  name: string; label: string; aliases: string[];
  identifiers: { type: string; id: string }[]; releases: Release[]; // newest first, as served
  links: { html: string };
}
export interface RawCatalogFile { schema_version: string; generated_at: string; total: number; result: Product[] }
