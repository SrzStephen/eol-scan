import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import {
  buildCaBundle, buildCatalog, CaError, CatalogUnavailableError, ConfigError, createFetch, defaultCacheDir,
  loadCatalog as coreLoadCatalog, loadConfig, scan, todayIso,
  type Config, type InventoryItem, type LoadedConfig, type ReportTier, type ScanResult, type Severity,
} from '@eol-scan/core';
import pkg from '../package.json' with { type: 'json' };
import { formatJson } from './format/json.js';
import { formatSarif } from './format/sarif.js';
import { formatTable, TIER_RANK } from './format/table.js';

export { formatTable, TIER_RANK } from './format/table.js';
export { formatJson } from './format/json.js';
export { formatSarif } from './format/sarif.js';

export interface CliIo { stdout(s: string): void; stderr(s: string): void; isTTY: boolean; stderrIsTTY?: boolean; env: Record<string, string | undefined>; cwd: string; now(): Date; readStdin?(): string }
export interface CliDeps { loadCatalog?: typeof coreLoadCatalog }

interface Options {
  failOn: 'none' | ReportTier;
  format: 'table' | 'json' | 'sarif';
  output?: string;
  offline?: boolean;
  refresh?: boolean;
  config?: string;
  today?: string;
  debugTls?: boolean;
  tfstate: string[];
}

class UsageError extends Error {}

function gitRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

const posix = (p: string): string => p.split('\\').join('/');

function describeConfigError(e: ConfigError): string {
  const where = e.line !== undefined ? `${e.path}:${e.line + 1}:${(e.column ?? 0) + 1}` : e.path;
  return `${where}: ${e.message}`;
}

function parseArgs(argv: string[], io: CliIo): Promise<{ paths: string[]; opts: Options } | { exit: number }> {
  const program = new Command('eol-scan');
  program
    .description('Scan a repository for end-of-life software versions')
    .argument('[paths...]', 'directories or files to scan (default: current directory)')
    .addOption(new Option('--fail-on <level>', 'exit 1 when findings at or above this level exist').choices(['none', 'orange', 'yellow', 'eoss', 'red']).default('none'))
    .addOption(new Option('--format <fmt>', 'output format').choices(['table', 'json', 'sarif']).default('table'))
    .option('--output <file>', 'write the report to a file instead of stdout')
    .option('--offline', 'use cached endoflife.date data only')
    .option('--refresh', 'ignore the cache TTL and refetch')
    .option('--config <path>', 'path to an .eolrc.toml')
    .option('--today <date>', 'treat this YYYY-MM-DD date as today')
    .option('--tfstate <file>', 'also scan a Terraform state or `terraform show -json` file (repeatable; - reads stdin)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--debug-tls', 'print the TLS trust sources to stderr')
    .version(pkg.version)
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout(s),
      writeErr: (s) => io.stderr(s),
      outputError: (s, write) => write(`eol-scan: ${s.replace(/^error: /, '')}`),
    });
  return new Promise((done) => {
    program.action((paths: string[], o: Record<string, unknown>) => {
      done({ paths, opts: { failOn: o['failOn'], format: o['format'], output: o['output'], offline: o['offline'], refresh: o['refresh'], config: o['config'], today: o['today'], debugTls: o['debugTls'], tfstate: o['tfstate'] } as Options });
    });
    program.parseAsync(argv, { from: 'user' }).then(() => done({ exit: 0 }), (e: unknown) => {
      if (e instanceof CommanderError) done({ exit: e.exitCode === 0 ? 0 : 2 });
      else throw e;
    });
  });
}

interface Target { root: string; files?: string[]; prefix: string }

function planTargets(paths: string[], io: CliIo): { base: string; targets: Target[] } {
  const cwd = resolve(io.cwd);
  const base = gitRoot(cwd) ?? cwd;
  const dirs: string[] = [];
  const files: string[] = [];
  for (const p of paths) {
    const abs = resolve(cwd, p);
    if (isDir(abs)) dirs.push(abs);
    else if (existsSync(abs)) files.push(abs);
  }
  if (paths.length === 0) dirs.push(cwd);
  const targets: Target[] = dirs.map((root) => ({ root, prefix: dirs.length + (files.length ? 1 : 0) > 1 ? posix(relative(base, root)) : '' }));
  if (files.length > 0) targets.push({ root: base, files, prefix: '' });
  return { base, targets };
}

const severities = (c: Config): Record<ReportTier, Severity> => ({
  red: c.tiers.red.severity, eoss: c.tiers.eoss.severity, yellow: c.tiers.yellow.severity, orange: c.tiers.orange.severity,
});

const withPrefix = (prefix: string, p: string): string => (prefix === '' ? p : `${prefix}/${p}`);

export async function runCli(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const parsed = await parseArgs(argv, io);
  if ('exit' in parsed) return parsed.exit;
  const { paths, opts } = parsed;

  try {
    if (opts.today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.today)) throw new UsageError(`--today must be YYYY-MM-DD, got "${opts.today}"`);
    const today = opts.today ?? todayIso(io.now());

    const bundle = buildCaBundle({ env: io.env });
    if (opts.debugTls) {
      for (const s of bundle.sources) io.stderr(`trust: ${s.kind}${s.path ? ` ${s.path}` : ''} (${s.count} certificates)\n`);
    }
    for (const w of bundle.warnings) io.stderr(`eol-scan: warning: ${w}\n`);

    const { base, targets } = planTargets(paths, io);
    // No existing path (e.g. pre-commit passing only deleted files): scan nothing, but still load config from base.
    const configRoots = targets.length > 0 ? targets.map((t) => t.root) : [base];
    const configs: LoadedConfig[] = configRoots.map((root) => {
      const lc = loadConfig(root, opts.config !== undefined ? { path: resolve(io.cwd, opts.config) } : {});
      for (const w of lc.warnings) io.stderr(`eol-scan: warning: ${lc.path ?? '.eolrc.toml'}:${w.line + 1}: ${w.message}\n`);
      return lc;
    });
    const catalogConfig: Config = configs[0]!.config;

    const load = deps.loadCatalog ?? coreLoadCatalog;
    const baseFetch = createFetch(bundle.ca, io.env);
    let progressShown = false;
    const progressFetch: typeof baseFetch = (...args) => {
      if (io.stderrIsTTY && !progressShown) { progressShown = true; io.stderr('fetching endoflife.date data…'); }
      return baseFetch(...args);
    };
    // Each target loads the catalog its own config asks for; targets sharing a TTL and API base URL share one load.
    const catalogs = new Map<string, { catalog: ReturnType<typeof buildCatalog>; fetchedAt: string; stale: boolean }>();
    const catalogFor = async (config: Config): Promise<{ catalog: ReturnType<typeof buildCatalog>; fetchedAt: string; stale: boolean }> => {
      const key = `${config.apiBaseUrl}\0${config.cacheTtlHours}`;
      let hit = catalogs.get(key);
      if (!hit) {
        const loaded = await load({
          dir: defaultCacheDir(io.env, process.platform, homedir()),
          ttlHours: config.cacheTtlHours,
          apiBaseUrl: config.apiBaseUrl,
          fetch: progressFetch,
          now: io.now,
          ...(opts.offline ? { offline: true } : {}),
          ...(opts.refresh ? { refresh: true } : {}),
        }).finally(() => { if (progressShown) { io.stderr('\r\x1b[2K'); progressShown = false; } });
        if (loaded.warning) io.stderr(`eol-scan: warning: ${loaded.warning}\n`);
        hit = { catalog: buildCatalog(loaded.raw), fetchedAt: loaded.fetchedAt, stale: loaded.stale };
        catalogs.set(key, hit);
      }
      return hit;
    };
    const first = await catalogFor(catalogConfig);

    const extraInputs: { path: string; text: string; abs?: string }[] = [];
    for (const p of [...new Set(opts.tfstate)]) {
      try {
        if (p === '-') extraInputs.push({ path: '<stdin>', text: io.readStdin ? io.readStdin() : readFileSync(0, 'utf8') });
        else extraInputs.push({ path: posix(p), text: readFileSync(resolve(io.cwd, p), 'utf8'), abs: resolve(io.cwd, p) });
      } catch (e) {
        throw new UsageError(`Could not read --tfstate ${p}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const result: ScanResult = { items: [], errors: [] };
    const itemSeverities = new Map<InventoryItem, Record<ReportTier, Severity>>();
    // Files a target scan already reported (items or errors), so a --tfstate naming one is not scanned twice.
    const reported = new Set<string>();
    for (const [n, t] of targets.entries()) {
      const config = configs[n]!.config;
      const r = await scan({ root: t.root, config, catalog: (await catalogFor(config)).catalog, today, ...(t.files ? { files: t.files } : {}) });
      for (const x of [...r.items, ...r.errors]) reported.add(resolve(t.root, x.file));
      const items = r.items
        .filter((i) => i.tier !== 'unknown' || config.unrecognised === 'hint')
        .map((i): InventoryItem => (t.prefix === '' ? i : { ...i, file: withPrefix(t.prefix, i.file), anchorFile: withPrefix(t.prefix, i.anchorFile) }));
      for (const i of items) itemSeverities.set(i, severities(config));
      result.items.push(...items);
      result.errors.push(...r.errors.map((e) => ({ ...e, file: withPrefix(t.prefix, e.file) })));
    }
    const extras = extraInputs.filter((x) => x.abs === undefined || !reported.has(x.abs)).map(({ path, text }) => ({ path, text }));
    if (extras.length > 0) {
      const config = configs[0]!.config;
      const r = await scan({ root: base, config, catalog: first.catalog, today, files: [], extraInputs: extras });
      const kept = r.items.filter((i) => i.tier !== 'unknown' || config.unrecognised === 'hint');
      for (const i of kept) itemSeverities.set(i, severities(config));
      result.items.push(...kept);
      result.errors.push(...r.errors);
    }
    for (const e of result.errors) io.stderr(`eol-scan: warning: ${e.file}: ${e.message}\n`);

    const color = io.isTTY && !io.env['NO_COLOR'] && opts.output === undefined;
    const text = opts.format === 'json'
      ? formatJson(result, { fetchedAt: first.fetchedAt, stale: first.stale })
      : opts.format === 'sarif'
        ? `${JSON.stringify(formatSarif(result, { toolVersion: pkg.version, severities: severities(catalogConfig), itemSeverities: (i) => itemSeverities.get(i) ?? severities(catalogConfig) }), null, 2)}\n`
        : formatTable(result, { color, hint: io.isTTY && opts.output === undefined });
    if (opts.output !== undefined) {
      const file = isAbsolute(opts.output) ? opts.output : resolve(io.cwd, opts.output);
      try { writeFileSync(file, text); } catch (e) { throw new UsageError(`Could not write ${opts.output}: ${e instanceof Error ? e.message : String(e)}`); }
    } else {
      io.stdout(text);
    }

    const threshold = opts.failOn === 'none' ? Infinity : TIER_RANK[opts.failOn];
    const failing = result.items.some((i) => !i.ignoredBy && i.tier in TIER_RANK && TIER_RANK[i.tier as ReportTier] >= threshold);
    return failing ? 1 : 0;
  } catch (e) {
    if (e instanceof ConfigError) io.stderr(`eol-scan: ${describeConfigError(e)}\n`);
    else if (e instanceof CatalogUnavailableError) io.stderr(`eol-scan: ${e.message}\nHint: connect to the network once to populate the cache (${defaultCacheDir(io.env, process.platform, homedir())}), then retry; drop --offline if it is set.\n`);
    else if (e instanceof CaError || e instanceof UsageError) io.stderr(`eol-scan: ${e.message}\n`);
    else io.stderr(`eol-scan: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
