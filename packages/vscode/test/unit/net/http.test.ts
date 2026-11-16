import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createFetch, describeNetworkError } from '../../../src/net/http.js';

// Certificates are generated per run (valid two days) in a temp dir, so nothing in the repo can expire.
let dir = '';
let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

describe.skipIf(!hasOpenssl)('createFetch', () => {
  let server: https.Server;
  let port = 0;
  let caPem = '';
  let proxy: http.Server;
  let proxyPort = 0;
  let connects = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eol-tls-')) + sep;
    const o = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'ignore' });
    o('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Test CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
    o('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=localhost');
    writeFileSync(dir + 'ext.cnf', 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n');
    o('x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'ext.cnf');
    caPem = readFileSync(dir + 'ca.pem', 'utf8');
    server = https.createServer({ key: readFileSync(dir + 'srv.key'), cert: readFileSync(dir + 'srv.pem') }, (_q, r) => { r.end('ok'); });
    await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
    port = (server.address() as AddressInfo).port;
    proxy = http.createServer();
    proxy.on('connect', (req, sock) => {
      connects++;
      const [h, p] = req.url!.split(':');
      const up = net.connect(Number(p), h === 'localhost' ? '127.0.0.1' : h!, () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.pipe(sock); sock.pipe(up);
      });
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
    });
    await new Promise<void>(res => proxy.listen(0, '127.0.0.1', res));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    proxy?.closeAllConnections();
    proxy?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('fails against a private CA with only public roots', async () => {
    const f = createFetch([...tls.rootCertificates], {});
    await expect(f(`https://localhost:${port}/`, { headers: {} })).rejects.toThrow();
  });
  it('succeeds when the private CA is in the bundle', async () => {
    const f = createFetch([...tls.rootCertificates, caPem], {});
    const r = await f(`https://localhost:${port}/`, { headers: {} });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('ok');
  });
  it('routes through HTTPS_PROXY and honours NO_PROXY', async () => {
    const ca = [...tls.rootCertificates, caPem];
    connects = 0;
    const viaProxy = createFetch(ca, { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` });
    expect((await viaProxy(`https://localhost:${port}/`, { headers: {} })).status).toBe(200);
    expect(connects).toBe(1);
    connects = 0;
    const bypass = createFetch(ca, { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'localhost' });
    expect((await bypass(`https://localhost:${port}/`, { headers: {} })).status).toBe(200);
    expect(connects).toBe(0);
  });
});

describe('describeNetworkError', () => {
  it('adds certificate hint', () => {
    expect(describeNetworkError(Object.assign(new Error('x'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })))
      .toBe('UNABLE_TO_GET_ISSUER_CERT_LOCALLY: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR.');
  });
  it('reads cause.code', () => {
    const e = new TypeError('fetch failed', { cause: Object.assign(new Error('y'), { code: 'CERT_HAS_EXPIRED' }) });
    expect(describeNetworkError(e)).toMatch(/^CERT_HAS_EXPIRED: /);
  });
  it('falls back to message', () => {
    expect(describeNetworkError(new Error('boom'))).toBe('boom');
  });
});
