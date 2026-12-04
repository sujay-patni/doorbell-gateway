import type { Storage } from '../storage.ts';

/** An OAuth client as the gateway sees it, from a Client ID Metadata Document or Dynamic Client Registration. */
export interface ClientInfo {
  clientId: string;
  name: string;
  redirectUris: string[];
  uri?: string;
  logoUri?: string;
  registration: 'cimd' | 'dcr';
}

export type MetadataFetcher = (url: string, init: RequestInit) => Promise<Response>;

const MAX_DOCUMENT_BYTES = 5 * 1024;
const DEFAULT_CACHE_MS = 3_600_000;
const MAX_CACHE_MS = 24 * 3_600_000;

/**
 * Resolves `client_id`s. URL-shaped ids are Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-
 * document): fetched over HTTPS with SSRF guards, validated, cached. Other ids are DCR registrations.
 */
export class ClientResolver {
  private readonly cache = new Map<string, { info: ClientInfo; until: number }>();
  private readonly storage: Storage;
  private readonly fetcher: MetadataFetcher;
  private readonly now: () => number;

  constructor(storage: Storage, fetcher: MetadataFetcher = fetch, now: () => number = Date.now) {
    this.storage = storage;
    this.fetcher = fetcher;
    this.now = now;
  }

  async resolve(clientId: string): Promise<ClientInfo | undefined> {
    if (clientId.startsWith('https://')) return this.fromDocument(clientId);
    const c = await this.storage.getClient(clientId);
    if (!c) return undefined;
    return {
      clientId: c.clientId,
      name: c.name,
      redirectUris: c.redirectUris,
      ...(c.uri !== undefined && { uri: c.uri }),
      ...(c.logoUri !== undefined && { logoUri: c.logoUri }),
      registration: 'dcr',
    };
  }

  private async fromDocument(clientId: string): Promise<ClientInfo | undefined> {
    const hit = this.cache.get(clientId);
    if (hit && hit.until > this.now()) return hit.info;
    if (!isSafeDocumentUrl(clientId)) return undefined;
    let res: Response;
    try {
      res = await this.fetcher(clientId, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return undefined;
    }
    if (res.status !== 200) return undefined;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > MAX_DOCUMENT_BYTES) return undefined;
    const text = await res.text();
    if (text.length > MAX_DOCUMENT_BYTES) return undefined;
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return undefined;
    }
    const info = parseClientDocument(clientId, doc);
    if (!info) return undefined;
    this.cache.set(clientId, { info, until: this.now() + cacheMs(res.headers.get('cache-control')) });
    return info;
  }
}

/** Validates a Client ID Metadata Document. Only public clients (`token_endpoint_auth_method: none`). */
export function parseClientDocument(clientId: string, doc: unknown): ClientInfo | undefined {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  if (d['client_id'] !== clientId) return undefined;
  const name = d['client_name'];
  if (typeof name !== 'string' || name.length === 0 || name.length > 128) return undefined;
  const uris = d['redirect_uris'];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20 || !uris.every(validRedirectUri))
    return undefined;
  const auth = d['token_endpoint_auth_method'];
  if (auth !== undefined && auth !== 'none') return undefined;
  const optionalHttps = (v: unknown) =>
    typeof v === 'string' && v.startsWith('https://') && v.length <= 512 ? v : undefined;
  const uri = optionalHttps(d['client_uri']);
  const logoUri = optionalHttps(d['logo_uri']);
  return {
    clientId,
    name,
    redirectUris: uris as string[],
    ...(uri !== undefined && { uri }),
    ...(logoUri !== undefined && { logoUri }),
    registration: 'cimd',
  };
}

/** HTTPS, a path, no credentials or fragment, and not an obviously internal host. */
export function isSafeDocumentUrl(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.pathname === '/' || u.port)
    return false;
  return !isInternalHost(u.hostname);
}

export function isInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal'))
    return true;
  if (!h.includes('.') && !h.includes(':')) return true; // single-label names
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (h.includes(':')) {
    return (
      h === '::' ||
      h === '::1' ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe80') ||
      h.startsWith('::ffff:')
    );
  }
  return false;
}

/** Redirect URIs: HTTPS, or `http` on a loopback address (native apps, RFC 8252). No fragments. */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && isLoopback(u.hostname);
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== 'http:' || !isLoopback(r.hostname)) return false;
  return registered.some((reg) => {
    try {
      const u = new URL(reg);
      return (
        u.protocol === 'http:' &&
        u.hostname === r.hostname &&
        u.pathname === r.pathname &&
        u.search === r.search
      );
    } catch {
      return false;
    }
  });
}

function cacheMs(header: string | null): number {
  const m = /max-age=(\d+)/.exec(header ?? '');
  if (!m) return DEFAULT_CACHE_MS;
  return Math.min(Number(m[1]) * 1000, MAX_CACHE_MS);
}
