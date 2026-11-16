import type { DisplaySettings, ReportTier, Severity } from '@eol-scan/core';

interface Inspected { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown }
export interface ConfigLike { inspect(key: string): Inspected | undefined; get<T>(key: string, defaultValue: T): T }

const TIERS: ReportTier[] = ['red', 'eoss', 'yellow', 'orange'];

/**
 * Severities are sent only when the user set them in VS Code, so that `.eolrc.toml` tier
 * severities apply otherwise (the server falls back to the config for missing keys).
 */
export function displaySettingsFrom(cfg: ConfigLike): DisplaySettings {
  const severity: Partial<Record<ReportTier, Severity>> = {};
  for (const t of TIERS) {
    const i = cfg.inspect(`severity.${t}`);
    const v = i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
    if (typeof v === 'string') severity[t] = v as Severity;
  }
  return { severity, offline: cfg.get('offline', false) };
}
