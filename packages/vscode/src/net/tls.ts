import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';

export const LINUX_BUNDLE_PATHS = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];

export interface TrustSource { kind: 'system' | 'linux-bundle' | 'bundled' | 'SSL_CERT_FILE' | 'SSL_CERT_DIR'; path?: string; count: number }
export interface CaBundle { ca: string[]; sources: TrustSource[]; warnings: string[] }
export interface CaDeps {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  systemCerts(): string[];
  bundledCerts(): string[];
  readFile(p: string): string;
  readDir(p: string): string[];
  exists(p: string): boolean;
}

export class CaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaError';
  }
}

const PEM_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const CERT_FILE_RE = /\.(pem|crt|cer)$|\.\d+$/;

export function splitPem(text: string): string[] {
  return text.match(PEM_RE) ?? [];
}

function defaults(): CaDeps {
  return {
    env: process.env,
    platform: process.platform,
    systemCerts: () => (typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : []),
    bundledCerts: () => [...tls.rootCertificates],
    readFile: p => fs.readFileSync(p, 'utf8'),
    readDir: p => fs.readdirSync(p),
    exists: p => fs.existsSync(p),
  };
}

export function buildCaBundle(overrides: Partial<CaDeps> = {}): CaBundle {
  const d: CaDeps = { ...defaults(), ...overrides };
  const ca: string[] = [];
  const sources: TrustSource[] = [];
  const warnings: string[] = [];

  let base: string[] = [];
  try { base = d.systemCerts(); } catch { base = []; }
  if (base.length > 0) {
    ca.push(...base);
    sources.push({ kind: 'system', count: base.length });
  } else {
    let found = false;
    if (d.platform === 'linux') {
      for (const p of LINUX_BUNDLE_PATHS) {
        if (!d.exists(p)) continue;
        let certs: string[] = [];
        try { certs = splitPem(d.readFile(p)); } catch { certs = []; }
        if (certs.length === 0) continue;
        ca.push(...certs);
        sources.push({ kind: 'linux-bundle', path: p, count: certs.length });
        found = true;
        break;
      }
    }
    if (!found) {
      const certs = d.bundledCerts();
      ca.push(...certs);
      sources.push({ kind: 'bundled', count: certs.length });
      warnings.push('System trust store unavailable; using Node.js bundled root certificates.');
    }
  }

  const file = d.env['SSL_CERT_FILE'];
  if (file) {
    let certs: string[] = [];
    try { certs = splitPem(d.readFile(file)); } catch { certs = []; }
    if (certs.length === 0) throw new CaError(`SSL_CERT_FILE ${file} could not be read or contains no PEM certificates.`);
    ca.push(...certs);
    sources.push({ kind: 'SSL_CERT_FILE', path: file, count: certs.length });
  }

  const dirVar = d.env['SSL_CERT_DIR'];
  if (dirVar) {
    const win = d.platform === 'win32';
    const join = win ? path.win32.join : path.posix.join;
    for (const dir of dirVar.split(win ? ';' : ':').filter(Boolean)) {
      let names: string[];
      try { names = d.readDir(dir); } catch {
        warnings.push(`SSL_CERT_DIR entry ${dir} could not be read; skipped.`);
        continue;
      }
      const certs: string[] = [];
      for (const name of names.filter(n => CERT_FILE_RE.test(n))) {
        const p = join(dir, name);
        try { certs.push(...splitPem(d.readFile(p))); } catch {
          warnings.push(`SSL_CERT_DIR file ${p} could not be read; skipped.`);
        }
      }
      ca.push(...certs);
      sources.push({ kind: 'SSL_CERT_DIR', path: dir, count: certs.length });
    }
  }

  return { ca: [...new Set(ca)], sources, warnings };
}
