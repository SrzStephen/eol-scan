export type Tier = 'red' | 'eoss' | 'yellow' | 'orange' | 'ok' | 'unknown';
export type ReportTier = 'red' | 'eoss' | 'yellow' | 'orange';
export type Severity = 'error' | 'warning' | 'information' | 'hint';
export type Source = 'lock' | 'versionfile' | 'range' | 'image' | 'ci' | 'iac' | 'code';
export type Ecosystem = 'runtime' | 'docker' | 'npm' | 'pypi' | 'gem' | 'composer' | 'maven' | 'nuget' | 'golang' | 'model';
export interface Position { line: number; character: number }
export interface Range { start: Position; end: Position }
export interface Release {
  name: string; codename: string | null; label: string; releaseDate: string;
  isLts: boolean; isEol: boolean; eolFrom: string | null;
  isEoas?: boolean; eoasFrom?: string | null;
  isEoes?: boolean; eoesFrom?: string | null; isMaintained: boolean;
  custom?: Record<string, string | null>;
  latest: { name: string; date: string; link: string | null } | null;
}
export interface Product {
  name: string; label: string; aliases: string[];
  identifiers: { type: string; id: string }[]; releases: Release[]; // newest first, as served
  links: { html: string };
  tags?: string[];
}
export interface RawCatalogFile { schema_version: string; generated_at: string; total: number; result: Product[] }
export interface TierSetting { enabled: boolean; severity: Severity }
export interface TierConfig { red: TierSetting; yellow: TierSetting & { days: number }; orange: TierSetting; eoss: TierSetting & { days: number } }
export type ExtendedSupport = 'enrolled' | 'declined';
export interface Classification { tier: ReportTier | 'ok'; kind?: 'eol' | 'eoas' | 'eoes'; date?: string; until?: string; daysUntil?: number }
