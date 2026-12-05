import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Diagnostic } from 'vscode-languageserver/node';
import {
  allDetectors, ConfigError, loadConfig, scan,
  type Catalog, type Config, type ConfigWarning, type InventoryItem, type ReportTier, type ScanError, type Severity,
} from '@eol-scan/core';
import { configDiagnostics, toDiagnostics } from './diagnostics.js';

export interface FolderState {
  uri: string;
  name: string;
  path: string;
  config: Config;
  configPath?: string;
  configError?: ConfigError;
  configWarnings: ConfigWarning[];
  items: InventoryItem[];
  errors: ScanError[];
  /** Files the last scan read beyond the collected ones (GitLab includes, ...), watched even without findings. */
  watch: string[];
  /** URIs this folder has published non-empty diagnostics for, so stale ones can be cleared. */
  published: Set<string>;
  /** Serialises rescans of one folder. */
  chain: Promise<void>;
  timer?: NodeJS.Timeout;
}

export function newFolder(uri: string, name: string, defaults: Config): FolderState {
  return { uri, name, path: fileURLToPath(uri), config: defaults, configWarnings: [], items: [], errors: [], watch: [], published: new Set(), chain: Promise.resolve() };
}

/** Reads the folder's own config. An invalid file is reported as a diagnostic and defaults are used instead. */
export function reloadConfig(f: FolderState, defaults: Config): void {
  delete f.configError;
  delete f.configPath;
  f.configWarnings = [];
  try {
    const lc = loadConfig(f.path);
    f.config = lc.config;
    f.configWarnings = lc.warnings;
    if (lc.path !== undefined) f.configPath = lc.path;
  } catch (e) {
    f.config = structuredClone(defaults);
    if (e instanceof ConfigError) {
      f.configError = e;
      f.configPath = e.path;
    } else {
      f.configError = new ConfigError(e instanceof Error ? e.message : String(e), '');
      delete f.configPath;
    }
  }
}

export async function scanFolder(f: FolderState, catalog: Catalog, today: string): Promise<void> {
  const r = await scan({ root: f.path, config: f.config, catalog, today });
  f.items = r.items.filter((i) => i.tier !== 'unknown' || f.config.unrecognised === 'hint');
  f.errors = r.errors;
  f.watch = r.watch ?? [];
}

export function severitiesFor(f: FolderState, override: Partial<Record<ReportTier, Severity>> | undefined): Record<ReportTier, Severity> {
  const t = f.config.tiers;
  return { red: override?.red ?? t.red.severity, eoss: override?.eoss ?? t.eoss.severity, yellow: override?.yellow ?? t.yellow.severity, orange: override?.orange ?? t.orange.severity };
}

/** All diagnostics for a folder keyed by file URI, plus empty arrays for URIs that dropped out since the last publish. */
export function folderDiagnostics(f: FolderState, override: Partial<Record<ReportTier, Severity>> | undefined): Map<string, Diagnostic[]> {
  const map = toDiagnostics(f.items, f.uri, severitiesFor(f, override), f.config.unrecognised);
  if (f.configPath !== undefined) {
    const cd = configDiagnostics(f.configError, f.configWarnings);
    if (cd.length > 0) map.set(pathToFileURL(f.configPath).href, cd);
  }
  for (const u of f.published) if (!map.has(u)) map.set(u, []);
  f.published = new Set([...map].filter(([, d]) => d.length > 0).map(([u]) => u));
  return map;
}

export function clearFolder(f: FolderState): Map<string, Diagnostic[]> {
  const map = new Map<string, Diagnostic[]>([...f.published].map((u) => [u, []]));
  f.published = new Set();
  return map;
}

/** Inputs that are read by detectors without being detector targets of their own. */
const EXTRA_GLOBS = ['**/.eolrc.toml', '**/*.tfvars', '**/*.tfvars.json', '**/*.tfstate', '**/*.tfstate.backup', '**/.env*'];

const anywhere = (g: string): string => (g.startsWith('**') ? g : `**/${g.replace(/^\.?\/+/, '')}`);

/**
 * Globs the client should watch: every detector glob, config and variable inputs, each folder's `config.include`
 * globs, and files the scan read beyond the collected ones (e.g. GitLab `include:` targets, with or without findings).
 */
export function watcherGlobs(folders: Iterable<FolderState> = []): string[] {
  const out = new Set<string>([...allDetectors.flatMap((d) => d.globs), ...EXTRA_GLOBS]);
  for (const f of folders) {
    for (const g of f.config.include) out.add(anywhere(g));
    for (const w of f.watch) out.add(anywhere(w));
  }
  return [...out];
}
