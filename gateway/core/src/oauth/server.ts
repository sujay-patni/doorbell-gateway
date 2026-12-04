import type { Context, Hono } from 'hono';
import { b64urlEncode, randomBytes, randomId, sha256Hex, utf8 } from '../encoding.ts';
import type { Logger } from '../log.ts';
import type { Storage } from '../storage.ts';
import type { CallGrant, GatewayTunnel } from '../tunnel.ts';
import {
  ClientResolver,
  type ClientInfo,
  type MetadataFetcher,
  redirectMatches,
  validRedirectUri,
} from './clients.ts';
import { verifyGrant } from './grants.ts';
import { messagePage, PAGE_HEADERS, waitingPage } from './pages.ts';

export interface OAuthOptions {
  publicUrl: string;
  storage: Storage;
  pairings?: PairingStore;
  hub: GatewayTunnel;
  logger: Logger;
  fetchClientMetadata?: MetadataFetcher;
  /** Dynamic Client Registration (deprecated in MCP, kept for older clients). Default true. */
  allowDcr?: boolean;
  accessTokenTtlMs?: number;
  refreshTokenTtlMs?: number;
  now?: () => number;
}

export interface PendingPairing {
  pairId: string;
  installId: string;
  client: ClientInfo;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource: string;
  scopes: string[];
  humanCode: string;
  expiresAt: number;
  outcome?: string; // redirect URL once decided
}

export const MAX_PENDING_PAIRINGS = 1000;

export interface PairingStore {
  put(pairing: PendingPairing, now: number): void | Promise<void>;
  get(pairId: string, now: number): PendingPairing | undefined | Promise<PendingPairing | undefined>;
  delete(pairId: string): void | Promise<void>;
}

class MemoryPairingStore implements PairingStore {
  private readonly records = new Map<string, PendingPairing>();

  put(pairing: PendingPairing, now: number): void {
    for (const [id, record] of this.records) if (record.expiresAt <= now) this.records.delete(id);
    if (!this.records.has(pairing.pairId) && this.records.size >= MAX_PENDING_PAIRINGS) {
      this.records.delete(this.records.keys().next().value!);
    }
    if (pairing.expiresAt > now) this.records.set(pairing.pairId, pairing);
  }

  get(pairId: string, now: number): PendingPairing | undefined {
    const pairing = this.records.get(pairId);
    return pairing && pairing.expiresAt > now ? pairing : undefined;
  }

  delete(pairId: string): void {
    this.records.delete(pairId);
  }
}

const CODE_TTL_MS = 60_000;
const PAIR_TTL_MS = 5 * 60_000;
const WORDS = [
  'TULIP',
  'MAPLE',
  'OTTER',
  'CEDAR',
  'HERON',
  'LOTUS',
  'RAVEN',
  'AMBER',
  'CORAL',
  'IVORY',
  'JADE',
  'LYNX',
  'MANGO',
  'OLIVE',
  'PEARL',
  'QUAIL',
];

/**
 * OAuth 2.1 authorization server and resource-server checks for every install, per MCP authorization:
 * RFC 8414 metadata, RFC 9728 protected resource metadata per connector, PKCE S256, RFC 8707 resource
 * indicators, RFC 9207 `iss`, CIMD and DCR clients, rotating refresh tokens with reuse detection.
 * The user consents on the phone (pairing); the browser page only shows the matching code.
 */
export class OAuthServer {
  readonly issuer: string;
  private readonly o: OAuthOptions;
  private readonly clients: ClientResolver;
  private readonly pending: PairingStore;
  private readonly resolving = new Set<string>();
  private readonly accessTtl: number;
  private readonly refreshTtl: number;

  constructor(options: OAuthOptions) {
    this.o = options;
    this.pending = options.pairings ?? new MemoryPairingStore();
    this.issuer = options.publicUrl.replace(/\/+$/, '');
    this.clients = new ClientResolver(options.storage, options.fetchClientMetadata, options.now);
    this.accessTtl = options.accessTokenTtlMs ?? 3_600_000;
    this.refreshTtl = options.refreshTokenTtlMs ?? 90 * 24 * 3_600_000;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  connectorUrl(installId: string): string {
    return `${this.issuer}/i/${installId}/mcp`;
  }

  resourceMetadataUrl(installId: string): string {
    return `${this.issuer}/.well-known/oauth-protected-resource/i/${installId}/mcp`;
  }

  /** `WWW-Authenticate` value for a 401 on a connector. */
  challenge(installId: string, invalidToken: boolean): string {
    return `Bearer resource_metadata="${this.resourceMetadataUrl(installId)}"${invalidToken ? ', error="invalid_token"' : ''}`;
  }

  /** Resource-server check of an access token for a connector. */
  async authenticate(installId: string, token: string): Promise<CallGrant | undefined> {
    const record = await this.o.storage.getToken(await sha256Hex(token));
    if (
      !record ||
      record.kind !== 'access' ||
      record.installId !== installId ||
      record.resource !== this.connectorUrl(installId) ||
      record.expiresAt <= this.now()
    ) {
      return undefined;
    }
    const grant = await this.o.storage.getGrant(record.grantId);
    if (!grant || grant.revokedAt !== undefined) return undefined;
    return {
      grantId: grant.grantId,
      clientId: grant.clientId,
      clientName: grant.clientName,
      scopes: grant.scopes,
    };
  }

  register(app: Hono): void {
    const asMetadata = () => ({
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      ...(this.o.allowDcr !== false && { registration_endpoint: `${this.issuer}/oauth/register` }),
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: 'https://github.com/sujay-patni/doorbell-gateway',
    });
    app.get('/.well-known/oauth-authorization-server', (c) =>
      c.json(asMetadata(), 200, { 'cache-control': 'max-age=3600' }),
    );

    app.get('/.well-known/oauth-protected-resource/i/:installId/mcp', async (c) => {
      const installId = c.req.param('installId');
      if (!(await this.o.storage.getInstall(installId))) return c.json({ error: 'not_found' }, 404);
      const catalog = (await this.o.storage.getCatalog(installId))?.catalog;
      return c.json(
        {
          resource: this.connectorUrl(installId),
          authorization_servers: [this.issuer],
          bearer_methods_supported: ['header'],
          ...(catalog && {
            scopes_supported: catalog.scopes.map((s) => s.id),
            resource_name: catalog.app.name,
          }),
        },
        200,
        { 'cache-control': 'max-age=300' },
      );
    });

    const registerHandler = async (c: Context) => {
      if (this.o.allowDcr === false)
        return c.json({ error: 'invalid_request', error_description: 'Registration is disabled' }, 400);
      const body = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      const uris = body?.['redirect_uris'];
      if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20 || !uris.every(validRedirectUri)) {
        return c.json({ error: 'invalid_redirect_uri' }, 400);
      }
      const rawName = body?.['client_name'];
      const name =
        typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 128) : 'Unnamed client';
      const clientUri = body?.['client_uri'];
      const uri =
        typeof clientUri === 'string' && clientUri.startsWith('https://')
          ? clientUri.slice(0, 512)
          : undefined;
      const clientId = randomId('dc');
      const issuedAt = Math.floor(this.now() / 1000);
      await this.o.storage.putClient({
        clientId,
        name,
        redirectUris: uris as string[],
        ...(uri !== undefined && { uri }),
        createdAt: this.now(),
      });
      this.o.logger('info', { event: 'oauth.register' });
      return c.json(
        {
          client_id: clientId,
          client_id_issued_at: issuedAt,
          client_name: name,
          redirect_uris: uris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          ...(typeof body?.['application_type'] === 'string' && {
            application_type: body['application_type'],
          }),
          ...(uri !== undefined && { client_uri: uri }),
        },
        201,
        { 'cache-control': 'no-store' },
      );
    };
    app.post('/oauth/register', registerHandler);
    app.post('/register', registerHandler); // 2025-03-26 default-path fallback

    const authorizeHandler = (c: { req: { url: string } }) => this.authorize(new URL(c.req.url).searchParams);
    app.get('/oauth/authorize', (c) => authorizeHandler(c));
    app.get('/authorize', (c) => authorizeHandler(c));

    app.get('/oauth/pair/:pairId', (c) => this.pairStatus(c.req.param('pairId')));

    const tokenHandler = async (c: { req: { raw: Request } }) => this.token(c.req.raw);
    app.post('/oauth/token', (c) => tokenHandler(c));
    app.post('/token', (c) => tokenHandler(c));

    app.post('/oauth/revoke', async (c) => {
      const form = await readForm(c.req.raw);
      const token = form.get('token');
      if (token) await this.revokeToken(token);
      return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
    });

    this.o.hub.handlers = {
      pairResult: (installId, frame) => this.onPairResult(installId, frame),
      grantSync: (installId, frame) => this.onGrantSync(installId, frame),
      grantsHash: (installId) => this.grantsHash(installId),
    };
  }

  // ---- Authorization endpoint ----

  private async authorize(q: URLSearchParams): Promise<Response> {
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';
    const client = clientId ? await this.clients.resolve(clientId) : undefined;
    // Until client and redirect URI are known good, errors are shown here, never redirected (RFC 6749 §4.1.2.1).
    if (!client)
      return messagePage('Unknown application', 'This application is not registered with the gateway.', 400);
    if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
      return messagePage(
        'Invalid redirect',
        'The application sent a redirect address it did not register.',
        400,
      );
    }
    const state = q.get('state') ?? undefined;
    const fail = (error: string, description: string) =>
      this.redirect(redirectUri, { error, error_description: description, state });

    if (q.get('response_type') !== 'code')
      return fail('unsupported_response_type', 'Only the code flow is supported');
    const challenge = q.get('code_challenge') ?? '';
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail('invalid_request', 'PKCE with S256 is required');
    }
    const resource = q.get('resource') ?? '';
    const m = /^(.*)\/i\/([A-Za-z0-9_-]{8,64})\/mcp$/.exec(resource);
    const installId = m && m[1] === this.issuer ? m[2]! : undefined;
    const install = installId ? await this.o.storage.getInstall(installId) : undefined;
    if (!installId || !install) return fail('invalid_target', 'Unknown resource');
    const catalog = (await this.o.storage.getCatalog(installId))?.catalog;
    if (!catalog) {
      return messagePage(
        'Finish setup in the app',
        'Open the app on your phone once so it can connect, then try again.',
      );
    }

    const known = new Set(catalog.scopes.map((s) => s.id));
    const asked = (q.get('scope') ?? '').split(' ').filter((s) => s && s !== 'offline_access');
    const scopes = asked.length === 0 ? [...known] : asked.filter((s) => known.has(s));
    if (scopes.length === 0) return fail('invalid_scope', 'No requested scope is offered by this app');

    if ((await this.o.hub.acceptUntil(installId)) <= this.now()) {
      return messagePage(
        'Turn on “Accept new connection”',
        `Open ${catalog.app.name} on your phone, go to the agents settings and turn on “Accept new connection”. Then reload this page.`,
      );
    }
    if (!(await this.o.hub.isConnected(installId))) {
      return messagePage(
        'Open the app',
        `Open ${catalog.app.name} on your phone so it can show the approval, then reload this page.`,
      );
    }

    const statusKey = randomId('p');
    const pairing: PendingPairing = {
      pairId: await pairingId(statusKey),
      installId,
      client,
      redirectUri,
      ...(state !== undefined && { state }),
      codeChallenge: challenge,
      resource,
      scopes,
      humanCode: humanCode(),
      expiresAt: this.now() + PAIR_TTL_MS,
    };
    await this.pending.put(pairing, this.now());
    const sent = await this.o.hub.send(installId, {
      v: 1,
      t: 'pair.request',
      pairId: pairing.pairId,
      code: pairing.humanCode,
      client: {
        clientId: client.clientId,
        name: client.name,
        ...(client.uri !== undefined && { uri: client.uri }),
        ...(client.logoUri !== undefined && { logoUri: client.logoUri }),
        registration: client.registration,
      },
      scopes,
      expiresAt: pairing.expiresAt,
    });
    if (!sent) {
      await this.pending.delete(pairing.pairId);
      return messagePage(
        'Open the app',
        'The app is not connected. Open it on your phone, then reload this page.',
      );
    }
    this.o.logger('info', { event: 'pair.request', installId });
    return new Response(null, {
      status: 303,
      headers: { location: `${this.issuer}/oauth/pair/${statusKey}`, 'cache-control': 'no-store' },
    });
  }

  private async pairStatus(statusKey: string): Promise<Response> {
    const p = await this.pending.get(await pairingId(statusKey), this.now());
    if (!p) {
      return messagePage(
        'Request expired',
        'This connection request has expired. Start again from the application.',
        410,
      );
    }
    if (p.outcome)
      return new Response(null, {
        status: 302,
        headers: { location: p.outcome, 'cache-control': 'no-store' },
      });
    const catalog = (await this.o.storage.getCatalog(p.installId))?.catalog;
    const titles = new Map(catalog?.scopes.map((s) => [s.id, s.title]) ?? []);
    return new Response(
      waitingPage({
        code: p.humanCode,
        clientName: p.client.name,
        clientHost: hostOf(p.client.clientId.startsWith('https://') ? p.client.clientId : p.redirectUri),
        appName: catalog?.app.name ?? 'the app',
        scopes: p.scopes.map((id) => ({ id, title: titles.get(id) ?? id })),
      }),
      { status: 200, headers: PAGE_HEADERS },
    );
  }

  private async onPairResult(installId: string, frame: Record<string, unknown>): Promise<void> {
    const id = frame['pairId'];
    if (typeof id !== 'string' || this.resolving.has(id)) return;
    this.resolving.add(id);
    try {
      const p = await this.pending.get(id, this.now());
      if (!p || p.installId !== installId || p.outcome) return;
      await this.resolvePairing(p, frame);
      await this.pending.put(p, this.now());
    } finally {
      this.resolving.delete(id);
    }
  }

  private async resolvePairing(p: PendingPairing, frame: Record<string, unknown>): Promise<void> {
    const { installId } = p;
    if (frame['approved'] !== true) {
      p.outcome = this.redirectUrl(p.redirectUri, {
        error: 'access_denied',
        error_description: 'Rejected on the phone',
        state: p.state,
      });
      this.o.logger('info', { event: 'pair.denied', installId });
      return;
    }
    const install = await this.o.storage.getInstall(installId);
    const payload = install ? await verifyGrant(frame['grant'], install) : undefined;
    if (
      !payload ||
      payload.clientId !== p.client.clientId ||
      payload.pairId !== p.pairId ||
      !payload.scopes.every((s) => p.scopes.includes(s)) ||
      (await this.o.storage.getGrant(payload.grantId))
    ) {
      p.outcome = this.redirectUrl(p.redirectUri, {
        error: 'access_denied',
        error_description: 'Invalid approval',
        state: p.state,
      });
      this.o.logger('warn', { event: 'pair.invalid_grant', installId });
      return;
    }
    await this.o.storage.putGrant({
      grantId: payload.grantId,
      installId,
      clientId: p.client.clientId,
      clientName: p.client.name,
      scopes: payload.scopes,
      jws: frame['grant'] as string,
      createdAt: this.now(),
    });
    const code = secret('dac');
    await this.o.storage.putCode(await sha256Hex(code), {
      grantId: payload.grantId,
      installId,
      clientId: p.client.clientId,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      resource: p.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    p.outcome = this.redirectUrl(p.redirectUri, { code, state: p.state });
    this.o.logger('info', { event: 'pair.approved', installId });
  }

  // ---- Token endpoint ----

  private async token(req: Request): Promise<Response> {
    const form = await readForm(req);
    const error = (code: string, description: string, status = 400) =>
      Response.json(
        { error: code, error_description: description },
        { status, headers: { 'cache-control': 'no-store' } },
      );
    const clientId = form.get('client_id') ?? basicClientId(req.headers.get('authorization'));
    if (!clientId) return error('invalid_client', 'client_id is required', 401);
    const grantType = form.get('grant_type');
    const resource = form.get('resource');

    if (grantType === 'authorization_code') {
      const code = form.get('code') ?? '';
      const used = await this.o.storage.consumeCode(await sha256Hex(code), this.now());
      if (!used) return error('invalid_grant', 'Unknown authorization code');
      const c = used.code;
      if (!used.firstUse) {
        // A replayed code: the first exchange may have been an attacker's. Revoke everything it produced.
        await this.revokeGrant(c.installId, c.grantId, 'code_replay');
        return error('invalid_grant', 'Authorization code already used');
      }
      if (c.expiresAt <= this.now()) return error('invalid_grant', 'Authorization code expired');
      if (c.clientId !== clientId) return error('invalid_grant', 'Code was issued to another client');
      if (form.get('redirect_uri') !== c.redirectUri)
        return error('invalid_grant', 'redirect_uri does not match');
      if (resource !== null && resource !== c.resource)
        return error('invalid_target', 'resource does not match');
      const verifier = form.get('code_verifier') ?? '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await s256(verifier)) !== c.codeChallenge) {
        return error('invalid_grant', 'PKCE verification failed');
      }
      const grant = await this.o.storage.getGrant(c.grantId);
      if (!grant || grant.revokedAt !== undefined)
        return error('invalid_grant', 'The connection was revoked');
      return this.issueTokens(c.grantId, c.installId, clientId, c.resource, grant.scopes);
    }

    if (grantType === 'refresh_token') {
      const presented = form.get('refresh_token') ?? '';
      const used = await this.o.storage.consumeRefresh(await sha256Hex(presented), this.now());
      if (!used) return error('invalid_grant', 'Unknown refresh token');
      const t = used.token;
      if (!used.firstUse) {
        await this.revokeGrant(t.installId, t.grantId, 'refresh_reuse');
        return error('invalid_grant', 'Refresh token already used; the connection was revoked');
      }
      if (t.expiresAt <= this.now()) return error('invalid_grant', 'Refresh token expired');
      if (t.clientId !== clientId) return error('invalid_grant', 'Token was issued to another client');
      if (resource !== null && resource !== t.resource)
        return error('invalid_target', 'resource does not match');
      const grant = await this.o.storage.getGrant(t.grantId);
      if (!grant || grant.revokedAt !== undefined)
        return error('invalid_grant', 'The connection was revoked');
      return this.issueTokens(t.grantId, t.installId, clientId, t.resource, grant.scopes);
    }

    return error('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  private async issueTokens(
    grantId: string,
    installId: string,
    clientId: string,
    resource: string,
    scopes: string[],
  ) {
    const access = secret('dat');
    const refresh = secret('drt');
    const now = this.now();
    await this.o.storage.putToken(await sha256Hex(access), {
      kind: 'access',
      grantId,
      installId,
      clientId,
      resource,
      expiresAt: now + this.accessTtl,
    });
    await this.o.storage.putToken(await sha256Hex(refresh), {
      kind: 'refresh',
      grantId,
      installId,
      clientId,
      resource,
      expiresAt: now + this.refreshTtl,
    });
    this.o.logger('info', { event: 'oauth.token', installId });
    return Response.json(
      {
        access_token: access,
        token_type: 'Bearer',
        expires_in: Math.floor(this.accessTtl / 1000),
        refresh_token: refresh,
        scope: scopes.join(' '),
      },
      { headers: { 'cache-control': 'no-store', pragma: 'no-cache' } },
    );
  }

  private async revokeToken(token: string): Promise<void> {
    const hash = await sha256Hex(token);
    const record = await this.o.storage.getToken(hash);
    if (!record) return;
    if (record.kind === 'access') {
      await this.o.storage.deleteToken(hash);
    } else {
      await this.revokeGrant(record.installId, record.grantId, 'client_revoked');
    }
  }

  /** Revokes at the gateway and tells the phone. */
  async revokeGrant(installId: string, grantId: string, reason: string): Promise<void> {
    await this.o.storage.revokeGrant(grantId, this.now());
    await this.o.hub.send(installId, { v: 1, t: 'grant.sync', revoked: [grantId] });
    this.o.logger('warn', { event: 'grant.revoked', installId, reason });
  }

  // ---- Grants from the phone ----

  private async onGrantSync(installId: string, frame: Record<string, unknown>): Promise<void> {
    const revoked = Array.isArray(frame['revoked']) ? frame['revoked'] : [];
    for (const id of revoked) {
      if (typeof id !== 'string') continue;
      const g = await this.o.storage.getGrant(id);
      if (g && g.installId === installId) {
        await this.o.storage.revokeGrant(id, this.now());
        this.o.logger('info', { event: 'grant.revoked', installId, reason: 'phone' });
      }
    }
    if (!Array.isArray(frame['grants'])) return;
    const install = await this.o.storage.getInstall(installId);
    if (!install) return;
    const held = new Set<string>();
    for (const jws of frame['grants']) {
      const payload = await verifyGrant(jws, install);
      if (!payload) continue;
      held.add(payload.grantId);
      const existing = await this.o.storage.getGrant(payload.grantId);
      if (!existing) {
        await this.o.storage.putGrant({
          grantId: payload.grantId,
          installId,
          clientId: payload.clientId,
          clientName: payload.clientName ?? 'Unknown client',
          scopes: payload.scopes,
          jws: jws as string,
          createdAt: payload.createdAt,
        });
      }
    }
    for (const g of await this.o.storage.listGrants(installId)) {
      if (!held.has(g.grantId)) {
        await this.o.storage.revokeGrant(g.grantId, this.now());
        this.o.logger('info', { event: 'grant.revoked', installId, reason: 'not_on_phone' });
      }
    }
  }

  async grantsHash(installId: string): Promise<string> {
    const ids = (await this.o.storage.listGrants(installId)).map((g) => g.grantId).sort();
    return `sha256:${await sha256Hex(ids.join('\n'))}`;
  }

  // ---- helpers ----

  private redirectUrl(base: string, params: Record<string, string | undefined>): string {
    const u = new URL(base);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set('iss', this.issuer);
    return u.toString();
  }

  private redirect(base: string, params: Record<string, string | undefined>): Response {
    return new Response(null, {
      status: 302,
      headers: { location: this.redirectUrl(base, params), 'cache-control': 'no-store' },
    });
  }
}

/** The signed phone grant carries a correlation ID; only the browser holds the status secret. */
async function pairingId(statusKey: string): Promise<string> {
  return `p_${(await sha256Hex(`doorbell-pair-status-v1/${statusKey}`)).slice(0, 32)}`;
}

function secret(prefix: string): string {
  return `${prefix}_${b64urlEncode(randomBytes(32))}`;
}

async function s256(verifier: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))));
}

function humanCode(): string {
  const b = randomBytes(2);
  return `${WORDS[b[0]! % WORDS.length]}-${10 + (b[1]! % 90)}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

async function readForm(req: Request): Promise<URLSearchParams> {
  const text = await req.text().catch(() => '');
  if (text.length > 16 * 1024) return new URLSearchParams();
  return new URLSearchParams(text);
}

function basicClientId(header: string | null): string | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? '');
  if (!m) return null;
  try {
    const [id] = atob(m[1]!).split(':');
    return id ? decodeURIComponent(id) : null;
  } catch {
    return null;
  }
}
