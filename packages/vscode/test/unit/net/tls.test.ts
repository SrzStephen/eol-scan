import { describe, it, expect } from 'vitest';
import { buildCaBundle, CaError, splitPem } from '../../../src/net/tls.js';

const pem = (s: string) => `-----BEGIN CERTIFICATE-----\n${s}\n-----END CERTIFICATE-----`;
const PEM_A = pem('AAAA');
const PEM_B = pem('BBBB');
const PEM_C = pem('CCCC');
const PEM_D = pem('DDDD');

describe('buildCaBundle', () => {
  it('system store is the default source', () => {
    const b = buildCaBundle({ env: {}, systemCerts: () => [PEM_A, PEM_B], bundledCerts: () => [PEM_C] });
    expect(b.ca).toEqual([PEM_A, PEM_B]);
    expect(b.sources).toEqual([{ kind: 'system', count: 2 }]);
  });
  it('empty system store falls back to first existing linux bundle', () => {
    const b = buildCaBundle({ env: {}, platform: 'linux', systemCerts: () => [], exists: p => p === '/etc/pki/tls/certs/ca-bundle.crt', readFile: () => PEM_A + '\n' + PEM_B });
    expect(b.sources).toEqual([{ kind: 'linux-bundle', path: '/etc/pki/tls/certs/ca-bundle.crt', count: 2 }]);
  });
  it('falls back to bundled roots with a warning', () => {
    const b = buildCaBundle({ env: {}, platform: 'darwin', systemCerts: () => [], bundledCerts: () => [PEM_C], exists: () => false });
    expect(b.ca).toEqual([PEM_C]);
    expect(b.warnings).toEqual(['System trust store unavailable; using Node.js bundled root certificates.']);
  });
  it('SSL_CERT_FILE and SSL_CERT_DIR are added to the system store', () => {
    const files: Record<string, string> = { '/c/extra.pem': PEM_B, '/d1/a.crt': PEM_C, '/d1/b.0': PEM_D, '/d1/readme.txt': 'x' };
    const b = buildCaBundle({
      env: { SSL_CERT_FILE: '/c/extra.pem', SSL_CERT_DIR: '/d1:/missing' }, platform: 'linux',
      systemCerts: () => [PEM_A], exists: p => p in files || p === '/d1',
      readFile: p => { if (!(p in files)) throw new Error('ENOENT'); return files[p]!; },
      readDir: p => { if (p !== '/d1') throw new Error('ENOENT'); return ['a.crt', 'b.0', 'readme.txt']; },
    });
    expect(b.ca).toEqual([PEM_A, PEM_B, PEM_C, PEM_D]);
    expect(b.sources.map(s => s.kind)).toEqual(['system', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);
    expect(b.warnings).toContain('SSL_CERT_DIR entry /missing could not be read; skipped.');
  });
  it('missing SSL_CERT_FILE is a hard error', () => {
    expect(() => buildCaBundle({ env: { SSL_CERT_FILE: '/nope.pem' }, systemCerts: () => [PEM_A], readFile: () => { throw new Error('ENOENT'); } })).toThrow(CaError);
  });
  it('SSL_CERT_FILE without any PEM block is a hard error', () => {
    expect(() => buildCaBundle({ env: { SSL_CERT_FILE: '/x.pem' }, systemCerts: () => [PEM_A], readFile: () => 'garbage' })).toThrow(/SSL_CERT_FILE/);
  });
  it('uses ; as SSL_CERT_DIR separator on win32', () => {
    const seen: string[] = [];
    buildCaBundle({
      env: { SSL_CERT_DIR: 'C:\\a;C:\\b' }, platform: 'win32', systemCerts: () => [PEM_A],
      readDir: p => { seen.push(p); return []; },
    });
    expect(seen).toEqual(['C:\\a', 'C:\\b']);
  });
  it('removes duplicates and warns on unreadable dir files', () => {
    const b = buildCaBundle({
      env: { SSL_CERT_DIR: '/d' }, platform: 'linux', systemCerts: () => [PEM_A, PEM_A],
      readDir: () => ['x.pem', 'y.pem'],
      readFile: p => { if (p.endsWith('y.pem')) throw new Error('EACCES'); return PEM_A; },
    });
    expect(b.ca).toEqual([PEM_A]);
    expect(b.warnings).toContain('SSL_CERT_DIR file /d/y.pem could not be read; skipped.');
  });
  it('splitPem extracts blocks', () => {
    expect(splitPem(`junk\n${PEM_A}\n\n${PEM_B}\n`)).toEqual([PEM_A, PEM_B]);
  });
});
