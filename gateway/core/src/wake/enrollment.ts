import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { b64urlDecode } from '../encoding.ts';
import { HourLimiter } from '../registration.ts';
import type { InstallRecord, Storage } from '../storage.ts';
import { verifySignature } from '../tunnel.ts';
import type { PushEnrollmentPolicy } from './dispatcher.ts';
import { parsePushTarget, record, validSubscriptionKey } from './targets.ts';

export const PUSH_UPDATE_TYP = 'doorbell-push+jws';
const MAX_BODY_BYTES = 8192;
const MAX_AGE_MS = 60_000;
const FUTURE_SKEW_MS = 5_000;

interface EnrollmentOptions {
  issuer: string;
  storage: Storage;
  allowed: PushEnrollmentPolicy;
  clientIp: (c: Context) => string | undefined;
  now: () => number;
}

export function registerPushEnrollment(app: Hono, options: EnrollmentOptions): void {
  const { issuer, storage, allowed, clientIp, now } = options;
  const requestLimit = new HourLimiter(120);
  app.put(
    '/v1/installs/:id/push',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: 'payload_too_large' }, 413),
    }),
    async (c) => {
      const receivedAt = now();
      if (!requestLimit.take(clientIp(c) ?? 'unknown', receivedAt)) {
        return c.json({ error: 'rate_limited' }, 429, { 'retry-after': '3600' });
      }
      if (c.req.header('content-type')?.trim().toLowerCase() !== 'application/jose') {
        return c.json({ error: 'unsupported_media_type' }, 415);
      }
      const id = c.req.param('id');
      const install = /^in_[A-Za-z0-9_-]{22}$/.test(id) && (await storage.getInstall(id));
      if (!install) return c.json({ error: 'unknown_install' }, 404);
      const jws = await c.req.text().catch(() => '');
      const payload = await verifyPushUpdate(jws, install, issuer, receivedAt);
      if (!payload) return c.json({ error: 'invalid_push_signature' }, 403);
      const target = payload.target === null ? null : parsePushTarget(payload.target);
      if (target === undefined) return c.json({ error: 'invalid_push_target' }, 400);
      if (!allowed(install.appId, target)) return c.json({ error: 'push_enrollment_disabled' }, 403);
      if (target?.provider === 'unifiedpush' && !(await validSubscriptionKey(target))) {
        return c.json({ error: 'invalid_push_target' }, 400);
      }
      switch (await storage.updatePushTarget(id, { ...payload, target }, now())) {
        case 'updated':
          return c.body(null, 204);
        case 'replayed':
          return c.json({ error: 'push_update_replayed' }, 409);
        case 'out_of_order':
          return c.json({ error: 'push_update_out_of_order' }, 409);
        case 'rate_limited':
          return c.json({ error: 'rate_limited' }, 429, { 'retry-after': '3600' });
        case 'missing':
          return c.json({ error: 'unknown_install' }, 404);
      }
    },
  );
}

async function verifyPushUpdate(jws: string, install: InstallRecord, issuer: string, now: number) {
  const parts = jws.length <= MAX_BODY_BYTES && jws.split('.');
  if (!parts || parts.length !== 3) return undefined;
  const [header, payload, signature] = parts as [string, string, string];
  const metadata = decode(header);
  const claims = decode(payload);
  if (
    !metadata ||
    Object.keys(metadata).length !== 2 ||
    metadata['alg'] !== install.alg ||
    metadata['typ'] !== PUSH_UPDATE_TYP ||
    !claims ||
    Object.keys(claims).length !== 5 ||
    claims['aud'] !== issuer ||
    claims['installId'] !== install.id ||
    !Object.hasOwn(claims, 'target')
  ) {
    return undefined;
  }
  const { iat, jti } = claims;
  if (
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    typeof jti !== 'string' ||
    !/^[A-Za-z0-9_-]{22}$/.test(jti)
  ) {
    return undefined;
  }
  const age = now - iat * 1000;
  if (
    age > MAX_AGE_MS ||
    age < -FUTURE_SKEW_MS ||
    !(await verifySignature(install, signature, `${header}.${payload}`))
  ) {
    return undefined;
  }
  return { jti, issuedAt: iat, target: claims['target'] };
}

function decode(part: string): Record<string, unknown> | undefined {
  try {
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(part)));
    return record(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}
