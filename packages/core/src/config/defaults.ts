import type { ReportTier, Severity, TierConfig } from '../types.js';

export interface IgnoreRule { product?: string; cycle?: string; file?: string; until?: string; reason?: string; index: number; line: number }
export interface Config {
  cacheTtlHours: number;
  unrecognised: 'off' | 'hint';
  include: string[];
  exclude: string[];
  /** Skip files matched by `.gitignore` files in the scan root (default false: state files are often ignored). */
  respectGitignore: boolean;
  apiBaseUrl: string;
  tiers: TierConfig;
  ignore: IgnoreRule[];
  /** `[ai]`: `sourceScan` turns scanning source files for model ids on or off (config files are always scanned). */
  ai: { sourceScan: boolean };
}

export const SCHEMA_URL = 'https://unpkg.com/eol-scan/schema/eolrc.schema.json';

export const DEFAULT_SEVERITIES: Record<ReportTier, Severity> = {
  red: 'error', eoss: 'warning', yellow: 'warning', orange: 'information',
};

export const DEFAULT_EXCLUDES: readonly string[] = ['**/node_modules/**', '**/.git/**', '**/vendor/**', '**/.venv/**', '**/dist/**', '**/.terraform/**', '**/target/**', '**/build/**', '**/venv/**', '**/.tox/**', '**/bower_components/**'];

export const DEFAULT_CONFIG: Config = {
  cacheTtlHours: 48,
  unrecognised: 'off',
  include: [],
  exclude: [],
  respectGitignore: false,
  apiBaseUrl: 'https://endoflife.date/api/v1',
  tiers: {
    red: { enabled: true, severity: DEFAULT_SEVERITIES.red },
    yellow: { enabled: true, severity: DEFAULT_SEVERITIES.yellow, days: 30 },
    orange: { enabled: true, severity: DEFAULT_SEVERITIES.orange },
    eoss: { enabled: true, severity: DEFAULT_SEVERITIES.eoss, days: 90 },
  },
  ignore: [],
  ai: { sourceScan: true },
};
