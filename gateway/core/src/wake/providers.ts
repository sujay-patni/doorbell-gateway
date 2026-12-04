import { b64urlEncode } from '../encoding.ts';
import { p256Point, sealWebPush, signedJwt, WAKE_SIGNAL } from './crypto.ts';
import { trustedPushEndpoint, type UnifiedPushSubscription } from './targets.ts';

export type { UnifiedPushSubscription } from './targets.ts';

export const WAKE_TTL_SECONDS = 15;

export type WakeFetch = (url: string, options: RequestInit) => Promise<Response>;
export type WakeResult = 'accepted' | 'unavailable' | 'skipped';

export interface WakeProvider<Target> {
  send(target: Target, signal: AbortSignal): Promise<WakeResult>;
}

export const noWake: WakeProvider<unknown> = {
  send: async () => 'skipped',
};

export interface FcmAppProfile {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

export function fcmProvider(
  profile: FcmAppProfile,
  send: WakeFetch = fetch,
  now: () => number = Date.now,
): WakeProvider<string> {
  if (
    !/^[a-z][a-z\d-]{4,28}[a-z\d]$/.test(profile.projectId) ||
    !/^[^@\s]+@[^@\s]+$/.test(profile.clientEmail)
  ) {
    throw new Error('Invalid FCM app profile');
  }
  const endpoint = `https://fcm.googleapis.com/v1/projects/${profile.projectId}/messages:send`;
  let cached: { token: string; expires: number } | undefined;
  let signingKey: Promise<CryptoKey> | undefined;

  async function accessToken(signal: AbortSignal): Promise<string> {
    const time = Math.floor(now() / 1000);
    if (cached && cached.expires > time + 30) return cached.token;
    signingKey ??= crypto.subtle.importKey(
      'pkcs8',
      privateKeyBytes(profile.privateKey),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const assertion = await signedJwt('RS256', await signingKey, {
      iss: profile.clientEmail,
      scope: FCM_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: time,
      exp: time + 3600,
    });
    signal.throwIfAborted();
    const response = await send(GOOGLE_TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('FCM credentials unavailable');
    }
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (
      typeof body.access_token !== 'string' ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(body.access_token) ||
      typeof body.expires_in !== 'number' ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    ) {
      throw new Error('Invalid FCM token response');
    }
    cached = { token: body.access_token, expires: time + Math.min(body.expires_in, 3600) };
    return cached.token;
  }

  return {
    async send(token, signal) {
      try {
        signal.throwIfAborted();
        const access = await accessToken(signal);
        signal.throwIfAborted();
        const response = await send(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              token,
              data: { wake: WAKE_SIGNAL },
              android: { priority: 'HIGH', ttl: `${WAKE_TTL_SECONDS}s`, collapse_key: 'doorbell-wake' },
            },
          }),
        });
        if (response.status === 401 && cached?.token === access) cached = undefined;
        await response.body?.cancel();
        return response.ok ? 'accepted' : 'unavailable';
      } catch {
        return 'unavailable';
      }
    },
  };
}

function privateKeyBytes(pem: string): Uint8Array<ArrayBuffer> {
  const content = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/.exec(
    pem,
  )?.[1];
  if (!content) throw new Error('Invalid FCM private key');
  return Uint8Array.from(atob(content.replace(/\s/g, '')), (c) => c.charCodeAt(0));
}

export interface VapidProfile {
  privateKey: JsonWebKey;
  subject: string;
}

export function unifiedPushProvider(
  origins: ReadonlySet<string>,
  vapid?: VapidProfile,
  send: WakeFetch = fetch,
  now: () => number = Date.now,
): WakeProvider<UnifiedPushSubscription> {
  let signingKey: Promise<CryptoKey> | undefined;
  const vapidPublic = vapid && b64urlEncode(p256Point(vapid.privateKey));
  if (vapid && !/^(?:mailto:\S+|https:\/\/\S+)$/.test(vapid.subject))
    throw new Error('Invalid VAPID contact');
  return {
    async send(target, signal) {
      try {
        signal.throwIfAborted();
        const endpoint = trustedPushEndpoint(target.endpoint, origins);
        if (!endpoint) return 'unavailable';
        const headers = new Headers({
          'content-type': 'application/octet-stream',
          'content-encoding': 'aes128gcm',
          ttl: String(WAKE_TTL_SECONDS),
        });
        if (vapid) {
          signingKey ??= crypto.subtle.importKey(
            'jwk',
            vapid.privateKey,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign'],
          );
          const token = await signedJwt('ES256', await signingKey, {
            aud: endpoint.origin,
            exp: Math.floor(now() / 1000) + 1800,
            sub: vapid.subject,
          });
          headers.set('authorization', `vapid t=${token}, k=${vapidPublic}`);
        }
        const body = await sealWebPush(target.p256dh, target.auth);
        signal.throwIfAborted();
        const response = await send(endpoint.href, {
          method: 'POST',
          redirect: 'error',
          headers,
          body,
          signal,
        });
        await response.body?.cancel();
        return response.ok ? 'accepted' : 'unavailable';
      } catch {
        return 'unavailable';
      }
    },
  };
}
