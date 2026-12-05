import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CatalogUnavailableError, type loadCatalog } from '@eol-scan/core';
import { cli, err, fixtureCatalog, out, repo } from './helpers.js';

const TODAY = ['--today', '2026-10-19'];

describe('runCli', () => {
  it('report-only by default: exit 0 even with red findings', async () => expect(await cli([...TODAY, repo('basic')])).toBe(0));

  it.each([['red', 1], ['yellow', 1], ['orange', 1], ['none', 0]] as const)('--fail-on=%s on red+orange repo → %i', async (lvl, code) =>
    expect(await cli([...TODAY, `--fail-on=${lvl}`, repo('basic')])).toBe(code));

  describe('eoss tier', () => {
    const eks = (): string => {
      const dir = mkdtempSync(join(tmpdir(), 'eol-cli-eoss-'));
      writeFileSync(join(dir, 'main.tf'), 'resource "aws_eks_cluster" "main" {\n  version = "1.33"\n}\n');
      return dir;
    };
    it.each([['eoss', 1], ['red', 0], ['yellow', 1], ['none', 0]] as const)('--fail-on=%s on an eoss-only repo → %i', async (lvl, code) =>
      expect(await cli([...TODAY, `--fail-on=${lvl}`, eks()])).toBe(code));
    it('--fail-on=eoss ignores yellow and orange', async () => expect(await cli([...TODAY, '--fail-on=eoss', repo('orange-only')])).toBe(0));
    it('reports the eoss group in the table', async () => {
      await cli([...TODAY, eks()]);
      expect(out()).toContain('Extended support only (1)');
      expect(out()).toContain('1 extended support only');
    });
  });

  describe('--tfstate', () => {
    const stateText = JSON.stringify({ version: 4, resources: [
      { module: 'module.eks', mode: 'managed', type: 'aws_eks_cluster', name: 'this', instances: [{ index_key: 0, attributes: { version: '1.33', password: 'hunter2-secret' } }] },
    ] }, null, 2);
    const empty = (): string => mkdtempSync(join(tmpdir(), 'eol-cli-tfstate-'));
    it('reads a state file given by path (repeatable)', async () => {
      const dir = empty();
      writeFileSync(join(dir, 'prod.json'), stateText);
      expect(await cli([...TODAY, '--fail-on=eoss', '--tfstate', join(dir, 'prod.json'), '--tfstate', join(dir, 'prod.json'), dir])).toBe(1);
      expect(out()).toContain('amazon-eks');
      expect(out()).not.toContain('hunter2-secret');
    });
    it('reads stdin with --tfstate -', async () => {
      expect(await cli([...TODAY, '--format=json', '--tfstate', '-', empty()], { stdin: stateText })).toBe(0);
      expect(out()).toContain('module.eks.aws_eks_cluster.this[0]');
      expect(out()).not.toContain('hunter2-secret');
    });
    it('auto-detects *.tfstate in the scanned directory', async () => {
      const dir = empty();
      writeFileSync(join(dir, 'terraform.tfstate'), stateText);
      await cli([...TODAY, '--format=json', dir]);
      expect(out()).toContain('aws_eks_cluster.this[0]');
    });
    it('a --tfstate file inside the scan root is reported once', async () => {
      const dir = empty();
      writeFileSync(join(dir, 'prod.tfstate'), stateText);
      await cli([...TODAY, '--format=json', '--tfstate', join(dir, 'prod.tfstate'), dir]);
      const items = (JSON.parse(out()) as { items: { id: string }[] }).items;
      expect(items).toHaveLength(1);
    });
    it('corrupted state never leaks values to output or stderr', async () => {
      const dir = empty();
      const bad = '{"resources":[{"attributes":{"password":"SENTINEL-pw-value","x":garbage}}]}';
      writeFileSync(join(dir, 'bad.json'), bad);
      writeFileSync(join(dir, 'terraform.tfstate'), bad);
      await cli([...TODAY, '--format=json', '--tfstate', join(dir, 'bad.json'), dir]);
      expect(err()).toContain('Not valid JSON');
      expect(out() + err()).not.toContain('SENTINEL');
      expect(out() + err()).not.toContain('-value');
      await cli([...TODAY, '--format=json', '--tfstate', '-', empty()], { stdin: '{"a":"SENTINEL-pw-value" x' });
      expect(out() + err()).not.toContain('SENTINEL');
    });
    it('warns when a --tfstate input is JSON but not state or plan JSON', async () => {
      const dir = empty();
      writeFileSync(join(dir, 'other.json'), '{"hello":1}');
      await cli([...TODAY, '--format=json', '--tfstate', join(dir, 'other.json'), empty()]);
      expect(err()).toMatch(/other\.json.*not a Terraform state/);
      expect((JSON.parse(out()) as { errors: { message: string }[] }).errors.map((e) => e.message).join()).toContain('not a Terraform state');
    });
    it('a missing file is a usage error', async () => {
      expect(await cli([...TODAY, '--tfstate', '/nonexistent/x.tfstate', empty()])).toBe(2);
      expect(err()).toContain('--tfstate');
    });
    describe('synthetic AWS + Azure state fixture', () => {
      const fixture = repo('../tfstate/terraform.tfstate');
      type Item = { context: string; product: string; tier: string; file: string };
      const items = (): Item[] => (JSON.parse(out()) as { items: Item[] }).items;
      const secrets = ['SYNTHETIC-SECRET-do-not-leak', 'SYNTHETIC-CERT-DATA', 'synthetic_admin'];
      it('--tfstate reports AWS and Azure resources, fails on red, and leaks no secrets', async () => {
        expect(await cli([...TODAY, '--format=json', '--fail-on=red', '--tfstate', fixture, empty()])).toBe(1);
        const got = items();
        expect(got.length).toBeGreaterThanOrEqual(30);
        const products = new Set(got.map((i) => i.product));
        for (const p of ['amazon-eks', 'amazon-rds-postgresql', 'aws-lambda', 'amazon-aurora-mysql', 'azure-kubernetes-service', 'azure-database-for-postgresql', 'dotnet'])
          expect(products).toContain(p);
        expect(got.some((i) => i.context === 'module.platform.module.db.aws_db_instance.this')).toBe(true);
        expect(got.some((i) => i.context === 'azurerm_kubernetes_cluster.aks_lts')).toBe(true);
        expect(out() + err()).not.toMatch(new RegExp(secrets.join('|')));
      });
      it('auto-detects the fixture directory and renders the table without secrets', async () => {
        expect(await cli([...TODAY, '--fail-on=none', dirname(fixture)])).toBe(0);
        expect(out()).toContain('azurerm_windows_web_app.web');
        expect(out()).toContain('aws_rds_global_cluster.global');
        expect(out() + err()).not.toMatch(new RegExp(secrets.join('|')));
      });
    });
  });

  it('--fail-on=yellow ignores orange-only repo', async () => expect(await cli([...TODAY, '--fail-on=yellow', repo('orange-only')])).toBe(0));
  it('--fail-on=orange fails on orange-only repo', async () => expect(await cli([...TODAY, '--fail-on=orange', repo('orange-only')])).toBe(1));

  it('ignored items never fail the run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eol-cli-'));
    writeFileSync(join(dir, '.nvmrc'), '16\n');
    writeFileSync(join(dir, '.eolrc.toml'), '[[ignore]]\nproduct = "nodejs"\ncycle = "16"\nreason = "pinned by vendor"\n');
    expect(await cli([...TODAY, '--fail-on=orange', dir])).toBe(0);
    expect(out()).toContain('1 ignored');
  });

  it('config error → exit 2 with position', async () => {
    expect(await cli([repo('bad-config')])).toBe(2);
    expect(err()).toMatch(/\.eolrc\.toml:1:\d+/);
    expect(err()).toMatch(/^eol-scan: /);
  });

  it('catalog unavailable → exit 2 with hint', async () => {
    const code = await cli([repo('basic')], { loadCatalog: async () => { throw new CatalogUnavailableError('No cached endoflife.date data is available and offline mode is on.'); } });
    expect(code).toBe(2);
    expect(err()).toMatch(/^eol-scan: No cached endoflife\.date data/m);
    expect(err()).toMatch(/--offline|network|cache/i);
  });

  it('bad SSL_CERT_FILE → exit 2', async () => {
    expect(await cli([repo('basic')], { env: { SSL_CERT_FILE: '/nonexistent/ca.pem' } })).toBe(2);
    expect(err()).toMatch(/^eol-scan: SSL_CERT_FILE/m);
  });

  it('usage errors → exit 2', async () => {
    expect(await cli(['--fail-on=purple', repo('basic')])).toBe(2);
    expect(await cli(['--format', 'xml', repo('basic')])).toBe(2);
    expect(await cli(['--today', 'yesterday', repo('basic')])).toBe(2);
    expect(await cli(['--bogus'])).toBe(2);
  });

  it('json format is versioned', async () => {
    await cli([...TODAY, '--format', 'json', repo('basic')]);
    const j = JSON.parse(out());
    expect(j.version).toBe(1);
    expect(j.items[0]).toMatchObject({ file: '.nvmrc', product: 'nodejs', cycle: '16', tier: 'red' });
    expect(j.catalog).toEqual({ fetchedAt: '2026-10-19T00:00:00.000Z', stale: false });
  });

  it('--output writes file instead of stdout', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'eol-cli-')), 'r.json');
    expect(await cli([...TODAY, '--format', 'json', '--output', file, repo('basic')])).toBe(0);
    expect(out()).toBe('');
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1);
  });

  it('passing file paths scans only those (pre-commit mode)', async () => {
    // Files are root-relative to the git root of cwd, so results use repo-relative paths.
    const rel = 'packages/core/test/fixtures/repos/basic';
    // Use an empty config: the repo's own .eolrc.toml excludes test fixtures from the self-scan.
    const emptyConfig = join(mkdtempSync(join(tmpdir(), 'eol-cli-')), '.eolrc.toml');
    writeFileSync(emptyConfig, '');
    expect(await cli([...TODAY, '--config', emptyConfig, '--format', 'json', `${rel}/.python-version`, 'README.md'])).toBe(0);
    const j = JSON.parse(out());
    expect(j.items.map((i: { file: string }) => i.file)).toEqual([`${rel}/.python-version`]);
  });

  it('every path nonexistent (e.g. pre-commit deleted files) → exit 0, empty result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eol-cli-'));
    expect(await cli([...TODAY, '--format', 'json', join(dir, 'deleted.txt')])).toBe(0);
    const j = JSON.parse(out());
    expect(j.items).toEqual([]);
  });

  it('warns on stale catalog on stderr', async () => {
    await cli([repo('basic')], { loadCatalog: async () => ({ raw: fixtureCatalog, fetchedAt: '2026-10-01T00:00:00.000Z', stale: true, warning: 'endoflife.date data is 18 days old' }) });
    expect(err()).toMatch(/^eol-scan: warning: endoflife\.date data is 18 days old$/m);
  });

  it('--debug-tls prints trust sources to stderr', async () => {
    await cli(['--debug-tls', '--offline', repo('basic')]);
    expect(err()).toMatch(/^trust: system \(\d+ certificates\)$/m);
  });

  describe('table hint', () => {
    const HINT = 'Gate CI with --fail-on eoss';
    it('shows on a TTY', async () => {
      await cli([...TODAY, repo('basic')], { isTTY: true });
      expect(out()).toContain(HINT);
    });
    it('is absent when not a TTY', async () => {
      await cli([...TODAY, repo('basic')]);
      expect(out()).not.toContain(HINT);
    });
    it('is absent with --output', async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'eol-hint-')), 'out.txt');
      await cli([...TODAY, '--output', file, repo('basic')], { isTTY: true });
      expect(readFileSync(file, 'utf8')).not.toContain(HINT);
    });
    it('still shows on a TTY with NO_COLOR, without colour codes', async () => {
      await cli([...TODAY, repo('basic')], { isTTY: true, env: { NO_COLOR: '1' } });
      expect(out()).toContain(HINT);
      expect(out()).not.toContain('\u001b[');
    });
  });

  it('--version prints the version and exits 0', async () => {
    expect(await cli(['--version'])).toBe(0);
    expect(out()).toMatch(/^\d+\.\d+\.\d+$/m);
  });

  const fetching: typeof loadCatalog = async (o) => {
    await o.fetch('https://example.invalid/x', { headers: {} }).catch(() => undefined);
    return { raw: fixtureCatalog, fetchedAt: '2026-10-19T00:00:00.000Z', stale: false };
  };
  it('writes "fetching endoflife.date data…" to stderr only when stderrIsTTY and a fetch happens', async () => {
    await cli([...TODAY, repo('basic')], { stderrIsTTY: true, loadCatalog: fetching });
    expect(err()).toContain('fetching endoflife.date data…');
    expect(err()).toContain('\r\x1b[2K');
    await cli([...TODAY, repo('basic')], { stderrIsTTY: true });
    expect(err()).not.toContain('fetching');
  });
  it('writes nothing extra when stderrIsTTY is false', async () => {
    await cli([...TODAY, repo('basic')], { stderrIsTTY: false, loadCatalog: fetching });
    expect(err()).toBe('');
  });
  it('exit codes are unchanged', async () => {
    expect(await cli([...TODAY, '--fail-on=red', repo('basic')], { stderrIsTTY: true, loadCatalog: fetching })).toBe(1);
    expect(await cli([...TODAY, repo('basic')], { stderrIsTTY: true, loadCatalog: fetching })).toBe(0);
  });

  describe('multiple targets use their own config', () => {
    const two = (): { a: string; b: string } => {
      const root = mkdtempSync(join(tmpdir(), 'eol-cli-multi-'));
      mkdirSync(join(root, '.git'));
      const a = join(root, 'a'); const b = join(root, 'b');
      for (const d of [a, b]) { mkdirSync(d); writeFileSync(join(d, '.nvmrc'), '14\n'); }
      writeFileSync(join(a, '.eolrc.toml'), 'api_base_url = "https://a.example/api"\ncache_ttl_hours = 1\n[tiers.red]\nseverity = "warning"\n');
      writeFileSync(join(b, '.eolrc.toml'), 'api_base_url = "https://b.example/api"\ncache_ttl_hours = 2\n[tiers.red]\nseverity = "error"\n');
      return { a, b };
    };
    it('loads the catalog per target with its api_base_url and TTL', async () => {
      const { a, b } = two();
      const seen: [string, number][] = [];
      const load: typeof loadCatalog = async (o) => { seen.push([o.apiBaseUrl, o.ttlHours]); return { raw: fixtureCatalog, fetchedAt: '2026-10-19T00:00:00.000Z', stale: false }; };
      await cli([...TODAY, a, b], { loadCatalog: load });
      expect(seen).toEqual([['https://a.example/api', 1], ['https://b.example/api', 2]]);
    });
    it('SARIF levels follow each item target config', async () => {
      const { a, b } = two();
      await cli([...TODAY, '--format=sarif', a, b], { cwd: dirname(a) });
      const results = (JSON.parse(out()) as { runs: { results: { level: string; locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }[] }[] }).runs[0]!.results;
      const level = (p: string): string => results.find((r) => r.locations[0]!.physicalLocation.artifactLocation.uri.startsWith(p))!.level;
      expect([level('a/'), level('b/')]).toEqual(['warning', 'error']);
    });
  });
});
