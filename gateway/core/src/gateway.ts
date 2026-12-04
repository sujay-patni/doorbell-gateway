import { Hono, type Context } from 'hono';
import { randomId, sha256Hex } from './encoding.ts';
import { authClass, silentLogger, userAgentClass, type LogEvent, type Logger } from './log.ts';
import { handleMcp } from './mcp.ts';
import { OAuthServer, type PairingStore } from './oauth/server.ts';
import type { MetadataFetcher } from './oauth/clients.ts';
import {
  DEFAULT_OPEN_IDLE_INSTALL_MS,
  DEFAULT_REGISTRATION_LIMITS,
  registerInstallRoutes,
  type RegistrationLimits,
  type RegistrationMode,
  type RegistrationState,
} from './registration.ts';
import type { Storage } from './storage.ts';
import { TunnelHub, type CallGrant, type GatewayTunnel, type TunnelLimits } from './tunnel.ts';
import type { PushEnrollmentPolicy, WakeHandler } from './wake/dispatcher.ts';
import { registerPushEnrollment } from './wake/enrollment.ts';

export interface GatewayOptions {
  /** Public base URL, e.g. `https://gw.example.dev`. Also the issuer used in the tunnel handshake. */
  publicUrl: string;
  storage: Storage;
  logger?: Logger;
  /** Optional connector relay for hosts running tunnels outside the HTTP gateway process. */
  tunnel?: GatewayTunnel;
  /** Bearer secret for `/v1/admin/*`. Admin routes are disabled when absent. */
  adminSecret?: string;
  /**
   * M1 development mode: registration returns a bearer token with access to every scope of that install.
   * Replaced by OAuth 2.1 in M2. Never enable on a public gateway.
   */
  devTokens?: boolean;
  wakeHoldMs?: number;
  limits?: Partial<TunnelLimits>;
  /** Requests per minute per install on the MCP endpoint. */
  requestsPerMinute?: number;
  /**
   * Which `Origin` headers a public (non-loopback) gateway accepts on the MCP endpoint.
   * - `'any'` (default): every Origin. The endpoint uses OAuth bearer tokens only (no cookies or other
   *   ambient credentials), and agent platforms' servers may send their own Origin. Any web page can
   *   therefore send requests, but it still needs a token from an on-phone approval.
   * - `'allowlist'`: only the gateway's own origin and `allowedOrigins`.
   * Loopback development gateways ignore this setting: they always accept only loopback origins and
   * `allowedOrigins` (MCP DNS-rebinding rule).
   */
  originPolicy?: OriginPolicy;
  /** How apps register installs: `'invite'` (default) or `'open'`. See RegistrationMode. */
  registration?: RegistrationMode;
  registrationLimits?: Partial<RegistrationLimits>;
  registrationState?: RegistrationState;
  /** When set, only these app IDs may register (both modes). */
  registrationAppIds?: string[];
  /**
   * The client IP used for registration rate limits. Adapters provide it (socket address, or a header
   * set by a trusted proxy such as `CF-Connecting-IP`). Without it all clients share one bucket.
   */
  clientIp?: (c: Context) => string | undefined;
  /**
   * Delete installs with no tunnel connection for this long (with their catalog, grants and tokens).
   * Default: 30 days in `open` mode, off (0) in `invite` mode, where a new install would need a new invite.
   */
  idleInstallMs?: number;
  /** Clock for tests. */
  now?: () => number;
  /** Extra Origins always accepted (for example a self-hoster's own web client). */
  allowedOrigins?: string[];
  wake?: WakeHandler;
  pushEnrollment?: PushEnrollmentPolicy;
  /** Fetches Client ID Metadata Documents (injectable for tests). Default: global fetch. */
  fetchClientMetadata?: MetadataFetcher;
  /** Dynamic Client Registration for older clients. Default true. */
  allowDcr?: boolean;
  accessTokenTtlMs?: number;
  pairings?: PairingStore;
}

export type OriginPolicy = 'any' | 'allowlist';

export interface Gateway {
  app: Hono;
  hub: TunnelHub;
  oauth: OAuthServer;
  createInvite(ttlMs?: number): Promise<{ invite: string; expiresAt: number }>;
  /**
   * Deletes installs idle for longer than `idleInstallMs` (skipping ones with a live tunnel). Adapters call
   * this periodically. Returns how many were deleted.
   */
  expireIdleInstalls(): Promise<number>;
  readonly registration: RegistrationMode;
  /** The public base URL without a trailing slash (the issuer). */
  readonly publicUrl: string;
}

export function createGateway(options: GatewayOptions): Gateway {
  const publicUrl = options.publicUrl.replace(/\/+$/, '');
  const logger = options.logger ?? silentLogger;
  const { storage } = options;
  const now = options.now ?? (() => Date.now());
  const registration: RegistrationMode = options.registration ?? 'invite';
  const idleInstallMs = options.idleInstallMs ?? (registration === 'open' ? DEFAULT_OPEN_IDLE_INSTALL_MS : 0);
  const hub = new TunnelHub({
    storage,
    logger,
    issuer: publicUrl,
    now,
    ...(options.limits && { limits: options.limits }),
  });
  const tunnel = options.tunnel ?? hub;
  const limiter = new WindowLimiter(options.requestsPerMinute ?? 120);
  const app = new Hono();
  // Access log: method, path, status and time. Never bodies or query strings (they can carry OAuth
  // state), and never the pairing ID: polling it is what hands the browser its authorization code.
  app.use('*', async (c, next) => {
    const started = Date.now();
    await next();
    logger('debug', {
      event: 'http',
      method: c.req.method,
      reason: new URL(c.req.url).pathname
        .replace(/^\/oauth\/pair\/[^/]+/, '/oauth/pair/:pairId')
        .slice(0, 200),
      status: c.res.status,
      ms: Date.now() - started,
      ua: userAgentClass(c.req.header('user-agent')),
    });
  });
  const oauth = new OAuthServer({
    publicUrl,
    storage,
    hub: tunnel,
    logger,
    pairings: options.pairings,
    ...(options.fetchClientMetadata && { fetchClientMetadata: options.fetchClientMetadata }),
    ...(options.allowDcr !== undefined && { allowDcr: options.allowDcr }),
    ...(options.accessTokenTtlMs !== undefined && { accessTokenTtlMs: options.accessTokenTtlMs }),
  });
  oauth.register(app);
  const own = new URL(publicUrl);
  // Browsers send Origin; agents' servers usually do not. The gateway's own origin is always acceptable.
  const allowedOrigins = new Set([own.origin, ...(options.allowedOrigins ?? [])]);
  const loopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  const originPolicy: OriginPolicy = options.originPolicy ?? 'any';
  // A loopback development gateway accepts only loopback origins (MCP DNS-rebinding rule). A public
  // gateway follows `originPolicy`; see GatewayOptions for the trade-off of the default.
  const originAllowed = (origin: string) => {
    if (allowedOrigins.has(origin)) return true;
    if (!loopback(own.hostname)) return originPolicy === 'any';
    try {
      return loopback(new URL(origin).hostname);
    } catch {
      return false;
    }
  };
  // DNS-rebinding defence for development gateways on loopback: only loopback Host names are served.
  const originClass = (origin: string | undefined): LogEvent['origin'] => {
    if (origin === undefined) return 'none';
    if (origin === own.origin) return 'own';
    return allowedOrigins.has(origin) ? 'listed' : 'other';
  };
  const hostAllowed = (host: string | undefined) => {
    if (!loopback(own.hostname)) return true;
    if (host === undefined) return false;
    return loopback(host.replace(/:\d+$/, ''));
  };

  async function createInvite(ttlMs = 7 * 24 * 3_600_000) {
    const invite = randomId('inv');
    const now = Date.now();
    await storage.createInvite(await sha256Hex(invite), now, now + ttlMs);
    logger('info', { event: 'invite.created' });
    return { invite, expiresAt: now + ttlMs };
  }

  app.get('/healthz', (c) => c.json({ ok: true }));

  app.post('/v1/admin/invites', async (c) => {
    if (!options.adminSecret) return c.json({ error: 'admin_disabled' }, 404);
    const auth = c.req.header('authorization') ?? '';
    const expected = `Bearer ${options.adminSecret}`;
    if ((await sha256Hex(auth)) !== (await sha256Hex(expected)))
      return c.json({ error: 'unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const hours =
      typeof body?.ttlHours === 'number' && body.ttlHours > 0 && body.ttlHours <= 720 ? body.ttlHours : 168;
    return c.json(await createInvite(hours * 3_600_000), 201);
  });

  registerInstallRoutes(app, {
    publicUrl,
    storage,
    logger,
    mode: registration,
    limits: { ...DEFAULT_REGISTRATION_LIMITS, ...options.registrationLimits },
    state: options.registrationState,
    ...(options.registrationAppIds && { appIds: options.registrationAppIds }),
    devTokens: options.devTokens === true,
    clientIp: options.clientIp ?? (() => undefined),
    now,
  });
  if (options.pushEnrollment) {
    registerPushEnrollment(app, {
      issuer: publicUrl,
      storage,
      allowed: options.pushEnrollment,
      clientIp: options.clientIp ?? (() => undefined),
      now,
    });
  }

  app.all('/i/:installId/mcp', async (c) => {
    const installId = c.req.param('installId');
    // Logged on arrival, before any gate, so a request that is refused or never completes still leaves a
    // trace. Only coarse classes are logged, never header values or tokens.
    const shape = {
      ua: userAgentClass(c.req.header('user-agent')),
      auth: authClass(c.req.header('authorization')),
      origin: originClass(c.req.header('origin')),
    };
    logger('info', { event: 'mcp.start', installId, method: c.req.method, ...shape });
    const install = await storage.getInstall(installId);
    if (!install)
      return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Unknown connector' } }, 404);
    const refused = (status: number, reason: string) =>
      logger('warn', { event: 'mcp.refused', installId, status, reason, method: c.req.method, ...shape });
    // Cheap transport gates before authentication (consume no rate-limit budget).
    if (c.req.method !== 'POST') {
      refused(405, 'method');
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    if (!hostAllowed(c.req.header('host'))) {
      refused(403, 'host');
      return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Host not allowed' } }, 403);
    }
    const origin = c.req.header('origin');
    if (origin !== undefined && !originAllowed(origin)) {
      refused(403, 'origin');
      return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } }, 403);
    }
    const header = c.req.header('authorization');
    const grant = await authenticate(installId, header);
    if (!grant) {
      refused(401, header === undefined ? 'no_token' : 'invalid_token');
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': oauth.challenge(installId, header !== undefined) },
      });
    }
    if (!limiter.take(installId)) {
      logger('warn', { event: 'rate_limited', installId });
      return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
    }
    return handleMcp(
      {
        hub: tunnel,
        storage,
        logger,
        wakeHoldMs: options.wakeHoldMs ?? 15_000,
        ...(options.wake && { wake: options.wake }),
        originAllowed,
      },
      installId,
      c.req.raw,
      grant,
    );
  });

  // The adapter upgrades `/t/:installId` before it reaches here.
  app.get('/t/:installId', (c) => c.text('WebSocket upgrade required', 426));

  async function authenticate(installId: string, header: string | undefined): Promise<CallGrant | undefined> {
    const match = /^Bearer ([A-Za-z0-9_-]{8,128})$/.exec(header ?? '');
    if (!match) return undefined;
    const token = match[1]!;
    if (token.startsWith('dbt_')) {
      if (!options.devTokens) return undefined;
      const owner = await storage.getDevTokenInstall(await sha256Hex(token));
      if (owner !== installId) return undefined;
      return { grantId: 'dev', clientId: 'dev', clientName: 'Development token', scopes: ['*'] };
    }
    return oauth.authenticate(installId, token);
  }

  async function expireIdleInstalls(): Promise<number> {
    if (!(idleInstallMs > 0)) return 0;
    let deleted = 0;
    for (const id of await storage.listIdleInstalls(now() - idleInstallMs, 500)) {
      if (await tunnel.isConnected(id)) continue;
      await storage.deleteInstall(id);
      deleted++;
      logger('info', { event: 'install.expired', installId: id });
    }
    return deleted;
  }

  return { app, hub, oauth, createInvite, expireIdleInstalls, registration, publicUrl };
}

/** Fixed one-minute windows per key; in memory (per process / per Durable Object). */
class WindowLimiter {
  private readonly counts = new Map<string, { window: number; count: number }>();
  private readonly perMinute: number;
  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }

  take(key: string, now = Date.now()): boolean {
    const window = Math.floor(now / 60_000);
    const entry = this.counts.get(key);
    if (!entry || entry.window !== window) {
      this.counts.set(key, { window, count: 1 });
      return true;
    }
    entry.count++;
    return entry.count <= this.perMinute;
  }
}
