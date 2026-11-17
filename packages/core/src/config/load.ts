import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse, TomlDate, TomlError } from 'smol-toml';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { DEFAULT_CONFIG, type Config, type IgnoreRule } from './defaults.js';

export * from './defaults.js';

export interface ConfigWarning { message: string; line: number }
export class ConfigError extends Error {
  constructor(message: string, public path: string, public line?: number, public column?: number) {
    super(message);
    this.name = 'ConfigError';
  }
}
export interface LoadedConfig { config: Config; path?: string; warnings: ConfigWarning[] }

const CONFIG_FILE = '.eolrc.toml';

const schema = JSON.parse(readFileSync(new URL('../../../../schema/eolrc.schema.json', import.meta.url), 'utf8')) as object;
const ajv = new Ajv2020({ allErrors: false, strict: false });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
const validate = ajv.compile(schema);

function isoDates(v: unknown): unknown {
  if (v instanceof TomlDate) return v.toISOString().slice(0, 10);
  if (Array.isArray(v)) return v.map(isoDates);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isoDates(x)]));
  return v;
}

function ignoreLines(text: string): number[] {
  const out: number[] = [];
  text.split(/\r?\n/).forEach((l, i) => { if (/^\s*\[\[ignore\]\]/.test(l)) out.push(i); });
  return out;
}

export function parseConfig(text: string, path: string): LoadedConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    if (e instanceof TomlError) throw new ConfigError(e.message, path, e.line - 1, e.column - 1);
    throw e;
  }
  const data = isoDates(raw) as Record<string, any>;
  if (!validate(data)) {
    const err = validate.errors![0]!;
    let key = err.instancePath.split('/').filter(Boolean).join('.');
    if (err.keyword === 'additionalProperties') {
      const extra = String((err.params as { additionalProperty: string }).additionalProperty);
      key = key ? `${key}.${extra}` : extra;
    }
    key = key.replace(/\.(\d+)(?=\.|$)/g, '[$1]');
    throw new ConfigError(`${key || '(root)'}: ${err.message ?? 'invalid'}`, path);
  }
  const lines = ignoreLines(text);
  const warnings: ConfigWarning[] = [];
  const ignore: IgnoreRule[] = ((data.ignore ?? []) as Record<string, string>[]).map((r, index) => {
    const line = lines[index] ?? 0;
    if (!r.until || !r.reason) warnings.push({ line, message: 'Ignore entry has no `until` or `reason`; add them so the suppression is reviewed.' });
    return { ...r, index, line } as IgnoreRule;
  });
  const t = data.tiers ?? {};
  const d = DEFAULT_CONFIG;
  const config: Config = {
    cacheTtlHours: data.cache_ttl_hours ?? d.cacheTtlHours,
    unrecognised: data.unrecognised ?? d.unrecognised,
    include: data.include ?? [...d.include],
    exclude: data.exclude ?? [...d.exclude],
    respectGitignore: data.respect_gitignore ?? d.respectGitignore,
    apiBaseUrl: data.api_base_url ?? d.apiBaseUrl,
    tiers: {
      red: { ...d.tiers.red, ...t.red },
      yellow: { ...d.tiers.yellow, ...t.yellow },
      orange: { ...d.tiers.orange, ...t.orange },
      eoss: { ...d.tiers.eoss, ...t.eoss },
    },
    ignore,
    ai: { sourceScan: data.ai?.source_scan ?? d.ai.sourceScan },
  };
  return { config, path, warnings };
}

function defaultStopDir(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function findConfigFile(startDir: string, stopDir?: string): string | undefined {
  let dir = resolve(startDir);
  const stop = stopDir ? resolve(stopDir) : defaultStopDir(dir);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    if (dir === stop) return undefined;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function loadConfig(startDir: string, opts: { path?: string; stopDir?: string } = {}): LoadedConfig {
  const path = opts.path ?? findConfigFile(startDir, opts.stopDir);
  if (!path) return { config: structuredClone(DEFAULT_CONFIG), warnings: [] };
  return parseConfig(readFileSync(path, 'utf8'), path);
}
