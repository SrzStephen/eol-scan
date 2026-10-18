import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

export interface FetchResponse { status: number; headers: { get(name: string): string | null }; text(): Promise<string> }
export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<FetchResponse>;

export function createFetch(ca: string[], env: Record<string, string | undefined>): FetchLike {
  const httpsProxy = env['HTTPS_PROXY'] ?? env['https_proxy'];
  const httpProxy = env['HTTP_PROXY'] ?? env['http_proxy'];
  const noProxy = env['NO_PROXY'] ?? env['no_proxy'];
  const dispatcher = new EnvHttpProxyAgent({
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(httpProxy ? { httpProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    connect: { ca },
    requestTls: { ca },
    proxyTls: { ca },
  });
  return (url, init) => undiciFetch(url, { headers: init.headers, dispatcher }) as Promise<FetchResponse>;
}

const CERT_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
]);

export function describeNetworkError(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = e?.code ?? e?.cause?.code;
  if (typeof code === 'string' && CERT_CODES.has(code)) {
    return `${code}: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR.`;
  }
  return String(e?.message ?? err);
}
