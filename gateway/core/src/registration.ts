import type { Context, Hono } from 'hono';
import { randomId, sha256Hex } from './encoding.ts';
import type { Logger } from './log.ts';
import type { InstallRecord, Storage } from './storage.ts';
import { validPublicJwk, verifySignature } from './tunnel.ts';

/**
 * How apps register installs.
 * - `'invite'` (default): `POST /v1/installs` needs a one-time invite code from the operator.
 * - `'open'`: anyone running an app can register its own install, within the limits below. Installs
 *   stay useless to others: calls need the phone that holds the key and an on-phone pairing approval.
 */
export type RegistrationMode = 'invite' | 'open';

export interface RegistrationLimits {
  /** Registrations per client IP per hour. Default 10. */
  perIpPerHour: number;
  /** Registrations per hour across all clients. Default 500. */
  globalPerHour: number;
  /** Challenges per client IP per hour (they are cheap but held in memory). Default 60. */
  challengesPerIpPerHour: number;
}

export const DEFAULT_REGISTRATION_LIMITS: RegistrationLimits = {
  perIpPerHour: 10,
  globalPerHour: 500,
  challengesPerIpPerHour: 60,
};

/** Install expiry in `open` mode unless configured: 30 days without a tunnel connection. */
export const DEFAULT_OPEN_IDLE_INSTALL_MS = 30 * 24 * 3_600_000;

export const REGISTRATION_CONTEXT = 'doorbell-register-v1';
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const MAX_OUTSTANDING_CHALLENGES = 10_000;

/**
 * What the app signs with its new install key to register (proof of possession). Lines joined by `\n`:
 * context, gateway issuer, challenge, app ID, alg, then the public key's `x` and `y` (`y` empty for EdDSA).
 */
export function registrationMessage(
  issuer: string,
  challenge: string,
  appId: string,
  alg: string,
  jwk: JsonWebKey,
): string {
  return [REGISTRATION_CONTEXT, issuer, challenge, appId, alg, jwk.x ?? '', jwk.y ?? ''].join('\n');
}

/** Fixed one-hour windows per key; in memory (per process / per Durable Object). */
export class HourLimiter {
  private readonly counts = new Map<string, { window: number; count: number }>();
  private readonly perHour: number;
  constructor(perHour: number) {
    this.perHour = perHour;
  }

  take(key: string, now: number): boolean {
    const window = Math.floor(now / 3_600_000);
    if (this.counts.size > 50_000) {
      for (const [k, v] of this.counts) if (v.window !== window) this.counts.delete(k);
    }
    const entry = this.counts.get(key);
    if (!entry || entry.window !== window) {
      this.counts.set(key, { window, count: 1 });
      return this.perHour >= 1;
    }
    entry.count++;
    return entry.count <= this.perHour;
  }
}

/** Single-use registration challenges, held in memory for five minutes. */
class Challenges {
  private readonly open = new Map<string, number>();

  issue(now: number): { challenge: string; expiresAt: number } | undefined {
    for (const [c, expiresAt] of this.open) if (expiresAt < now) this.open.delete(c);
    if (this.open.size >= MAX_OUTSTANDING_CHALLENGES) return undefined;
    const challenge = randomId('rch');
    const expiresAt = now + CHALLENGE_TTL_MS;
    this.open.set(challenge, expiresAt);
    return { challenge, expiresAt };
  }

  /** True once per issued, unexpired challenge. */
  consume(challenge: string, now: number): boolean {
    const expiresAt = this.open.get(challenge);
    if (expiresAt === undefined) return false;
    this.open.delete(challenge);
    return expiresAt >= now;
  }
}

const APP_ID = /^[a-z0-9]+([.-][a-z0-9]+)+$/;

export type RegistrationBucket = 'challenge' | 'install' | 'global';

export interface RegistrationState {
  take(bucket: RegistrationBucket, key: string, now: number): boolean | Promise<boolean>;
  issue(now: number): ReturnType<Challenges['issue']> | Promise<ReturnType<Challenges['issue']>>;
  consume(challenge: string, now: number): boolean | Promise<boolean>;
}

function memoryRegistrationState(limits: RegistrationLimits): RegistrationState {
  const challenges = new Challenges();
  const limiters = {
    challenge: new HourLimiter(limits.challengesPerIpPerHour),
    install: new HourLimiter(limits.perIpPerHour),
    global: new HourLimiter(limits.globalPerHour),
  };
  return {
    take: (bucket, key, now) => limiters[bucket].take(key, now),
    issue: (now) => challenges.issue(now),
    consume: (challenge, now) => challenges.consume(challenge, now),
  };
}

export interface RegistrationDeps {
  publicUrl: string;
  storage: Storage;
  logger: Logger;
  mode: RegistrationMode;
  limits: RegistrationLimits;
  state?: RegistrationState;
  /** When set, only these app IDs may register. */
  appIds?: string[];
  devTokens: boolean;
  /** The client's IP for rate limits; undefined shares one bucket. */
  clientIp: (c: Context) => string | undefined;
  now: () => number;
}

/** `POST /v1/installs/challenge` and `POST /v1/installs`. */
export function registerInstallRoutes(app: Hono, deps: RegistrationDeps): void {
  const { storage, logger, publicUrl } = deps;
  const state = deps.state ?? memoryRegistrationState(deps.limits);
  const allowedApps = deps.appIds && new Set(deps.appIds);
  const ipKey = (c: Context) => `ip:${deps.clientIp(c) ?? 'unknown'}`;
  const refuse = (c: Context, status: 400 | 403 | 429 | 503, error: string) => {
    logger(status === 400 ? 'info' : 'warn', { event: 'install.refused', status, reason: error });
    return c.json({ error }, status, status === 429 ? { 'retry-after': '3600' } : undefined);
  };

  app.post('/v1/installs/challenge', async (c) => {
    const now = deps.now();
    if (!(await state.take('challenge', ipKey(c), now))) return refuse(c, 429, 'rate_limited');
    const issued = await state.issue(now);
    if (!issued) return refuse(c, 503, 'busy');
    return c.json({ ...issued, registration: deps.mode }, 201);
  });

  app.post('/v1/installs', async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    if (typeof body !== 'object' || body === null) return refuse(c, 400, 'invalid_request');
    const { invite, appId, alg, publicKeyJwk, challenge, sig } = body as Record<string, unknown>;
    if (
      typeof appId !== 'string' ||
      !APP_ID.test(appId) ||
      appId.length > 128 ||
      typeof challenge !== 'string' ||
      challenge.length > 64 ||
      typeof sig !== 'string' ||
      sig.length > 200 ||
      (invite !== undefined && typeof invite !== 'string')
    ) {
      return refuse(c, 400, 'invalid_request');
    }
    if (!validPublicJwk(alg, publicKeyJwk)) return refuse(c, 400, 'invalid_key');
    if (deps.mode === 'invite' && typeof invite !== 'string') return refuse(c, 403, 'invite_required');
    if (allowedApps && !allowedApps.has(appId)) return refuse(c, 403, 'app_not_allowed');

    const now = deps.now();
    // Limits before the signature check, so floods cost no crypto.
    if (!(await state.take('install', ipKey(c), now))) return refuse(c, 429, 'rate_limited');
    if (!(await state.take('global', 'global', now))) return refuse(c, 429, 'rate_limited');
    if (!(await state.consume(challenge, now))) return refuse(c, 403, 'invalid_challenge');

    const jwk: JsonWebKey =
      alg === 'ES256'
        ? { kty: 'EC', crv: 'P-256', x: publicKeyJwk.x!, y: publicKeyJwk.y! }
        : { kty: 'OKP', crv: 'Ed25519', x: publicKeyJwk.x! };
    const candidate: InstallRecord = {
      id: randomId('in'),
      appId,
      alg: alg as InstallRecord['alg'],
      publicKeyJwk: jwk,
      createdAt: now,
      lastSeenAt: now,
    };
    const message = registrationMessage(publicUrl, challenge, appId, candidate.alg, jwk);
    if (!(await verifySignature(candidate, sig, message))) return refuse(c, 403, 'invalid_signature');

    // Open mode ignores invites, so apps that still send one keep working when an operator opens up.
    if (deps.mode === 'invite') {
      if (!(await storage.consumeInvite(await sha256Hex(String(invite)), candidate.id, now))) {
        return refuse(c, 403, 'invalid_invite');
      }
    }
    await storage.createInstall(candidate);
    let devToken: string | undefined;
    if (deps.devTokens) {
      devToken = randomId('dbt');
      await storage.putDevToken(await sha256Hex(devToken), candidate.id, now);
    }
    logger('info', { event: 'install.created', installId: candidate.id, reason: deps.mode });
    return c.json(
      {
        installId: candidate.id,
        connectorUrl: `${publicUrl}/i/${candidate.id}/mcp`,
        tunnelUrl: `${publicUrl.replace(/^http/, 'ws')}/t/${candidate.id}`,
        ...(devToken && { devToken }),
      },
      201,
    );
  });
}
