import { b64urlDecode } from '../encoding.ts';

export interface UnifiedPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushTarget =
  { provider: 'fcm'; token: string } | ({ provider: 'unifiedpush' } & UnifiedPushSubscription);

export function parsePushTarget(value: unknown): PushTarget | undefined {
  if (!record(value)) return undefined;
  if (
    value['provider'] === 'fcm' &&
    Object.keys(value).length === 2 &&
    typeof value['token'] === 'string' &&
    /^[!-~]{1,4096}$/.test(value['token'])
  ) {
    return { provider: 'fcm', token: value['token'] };
  }
  if (
    value['provider'] === 'unifiedpush' &&
    Object.keys(value).length === 4 &&
    typeof value['endpoint'] === 'string' &&
    value['endpoint'].length <= 2048 &&
    typeof value['p256dh'] === 'string' &&
    /^[A-Za-z0-9_-]{87}$/.test(value['p256dh']) &&
    typeof value['auth'] === 'string' &&
    /^[A-Za-z0-9_-]{22}$/.test(value['auth'])
  ) {
    return {
      provider: 'unifiedpush',
      endpoint: value['endpoint'],
      p256dh: value['p256dh'],
      auth: value['auth'],
    };
  }
  return undefined;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function trustedPushEndpoint(endpoint: string, origins: ReadonlySet<string>): URL | undefined {
  try {
    const url = new URL(endpoint);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash && origins.has(url.origin)) {
      return url;
    }
  } catch {
    return undefined;
  }
}

export async function validSubscriptionKey(target: UnifiedPushSubscription): Promise<boolean> {
  try {
    const key = b64urlDecode(target.p256dh);
    if (key.length !== 65 || key[0] !== 4 || b64urlDecode(target.auth).length !== 16) return false;
    await crypto.subtle.importKey('raw', key, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return true;
  } catch {
    return false;
  }
}
