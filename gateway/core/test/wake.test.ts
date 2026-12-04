import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  b64urlDecode,
  b64urlEncode,
  fcmProvider,
  noWake,
  unifiedPushProvider,
  utf8,
  wakeDispatcher,
  wakeFromConfig,
  type InstallRecord,
  type WakeFetch,
} from '../src/index.ts';

function receiverKeys() {
  const receiver = createECDH('prime256v1');
  const publicKey = receiver.generateKeys();
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  return { receiver, publicKey, auth };
}

describe('wake provider transport', () => {
  it('uses a scoped service account assertion and sends only a wake signal to FCM v1', async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: Uint8Array.of(1, 0, 1),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString(
      'base64',
    );
    const clientEmail = 'fake-wake@example.invalid';
    const calls: { url: string; options: RequestInit }[] = [];
    const fake: WakeFetch = async (url, options) => {
      calls.push({ url, options });
      if (url === 'https://oauth2.googleapis.com/token') {
        const assertion = new URLSearchParams(String(options.body)).get('assertion')!;
        const [header, payload, signature] = assertion.split('.') as [string, string, string];
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
        expect(claims).toMatchObject({
          scope: 'https://www.googleapis.com/auth/firebase.messaging',
          aud: url,
          iss: clientEmail,
        });
        expect(
          await crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            pair.publicKey,
            b64urlDecode(signature),
            utf8(`${header}.${payload}`),
          ),
        ).toBe(true);
        return Response.json({ access_token: 'synthetic-token-only', expires_in: 3600 });
      }
      return new Response(null, { status: 200 });
    };
    const send = fcmProvider(
      {
        projectId: 'example-wake-project',
        clientEmail,
        privateKey: `-----BEGIN PRIVATE KEY-----\n${privateKey}\n-----END PRIVATE KEY-----`,
      },
      fake,
    );
    const signal = new AbortController().signal;
    expect(await send.send('synthetic-recipient', signal)).toBe('accepted');
    expect(await send.send('synthetic-recipient-2', signal)).toBe('accepted');
    expect(calls).toHaveLength(3);
    expect(calls[1]?.url).toBe('https://fcm.googleapis.com/v1/projects/example-wake-project/messages:send');
    const outgoing = calls[1]!.options;
    expect(outgoing).toMatchObject({ method: 'POST', signal, redirect: 'error' });
    expect(new Headers(outgoing.headers).get('authorization')).toBe('Bearer synthetic-token-only');
    expect(JSON.parse(String(outgoing.body))).toEqual({
      message: {
        token: 'synthetic-recipient',
        data: { wake: 'connect' },
        android: { priority: 'HIGH', ttl: '15s', collapse_key: 'doorbell-wake' },
      },
    });
  });

  it('posts one RFC8291-encrypted signal and optional VAPID identification on UnifiedPush', async () => {
    const { receiver, publicKey, auth } = receiverKeys();
    const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const origin = 'https://push.example.invalid';
    const endpoint = `${origin}/synthetic-endpoint`;
    const send: WakeFetch = async (url, options) => {
      expect(url).toBe(endpoint);
      expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
      const headers = new Headers(options.headers);
      expect(headers.get('content-encoding')).toBe('aes128gcm');
      expect(headers.get('content-type')).toBe('application/octet-stream');
      expect(headers.get('ttl')).toBe('15');
      const authz = /^vapid t=([^,]+), k=(.+)$/.exec(headers.get('authorization') ?? '')!;
      expect(authz).toBeTruthy();
      const [header, payload, signature] = authz[1]!.split('.') as [string, string, string];
      expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({ aud: origin });
      expect(
        await crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          vapid.publicKey,
          b64urlDecode(signature),
          utf8(`${header}.${payload}`),
        ),
      ).toBe(true);
      expect(authz[2]).toBe(
        b64urlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey))),
      );

      // Independent recipient implementation using Node crypto.
      const wire = Buffer.from(options.body as ArrayBuffer);
      const salt = wire.subarray(0, 16);
      expect(wire.readUInt32BE(16)).toBeGreaterThan(24);
      const endOfKey = 21 + wire.readUInt8(20);
      const senderKey = wire.subarray(21, endOfKey);
      const input = hkdfSync(
        'sha256',
        receiver.computeSecret(senderKey),
        auth,
        Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey]),
        32,
      );
      const key = hkdfSync('sha256', Buffer.from(input), salt, 'Content-Encoding: aes128gcm\0', 16);
      const nonce = hkdfSync('sha256', Buffer.from(input), salt, 'Content-Encoding: nonce\0', 12);
      const aes = createDecipheriv('aes-128-gcm', Buffer.from(key), Buffer.from(nonce));
      aes.setAuthTag(wire.subarray(-16));
      const body = Buffer.concat([aes.update(wire.subarray(endOfKey, -16)), aes.final()]);
      expect(body).toEqual(Buffer.from('connect\u0002'));
      return new Response(null, { status: 201 });
    };
    const provider = unifiedPushProvider(
      new Set([origin]),
      {
        privateKey: await crypto.subtle.exportKey('jwk', vapid.privateKey),
        subject: 'mailto:operator@example.invalid',
      },
      send,
    );
    expect(
      await provider.send(
        {
          endpoint,
          p256dh: publicKey.toString('base64url'),
          auth: auth.toString('base64url'),
        },
        new AbortController().signal,
      ),
    ).toBe('accepted');
  });

  it('uses no network for None, an aborted request, or an endpoint outside its configured HTTPS origin', async () => {
    const calls: string[] = [];
    const provider = unifiedPushProvider(
      new Set(['https://push.example.invalid']),
      undefined,
      async (url) => {
        calls.push(url);
        return new Response(null, { status: 201 });
      },
    );
    const subscription = { endpoint: '', p256dh: 'fixture', auth: 'fixture' };
    const signal = new AbortController().signal;
    expect(await noWake.send(undefined, signal)).toBe('skipped');
    for (const endpoint of [
      'http://push.example.invalid/target',
      'https://unlisted.example.invalid/target',
      'https://user@push.example.invalid/target',
    ]) {
      expect(await provider.send({ ...subscription, endpoint }, signal)).toBe('unavailable');
    }
    expect(await provider.send(subscription, AbortSignal.abort())).toBe('unavailable');
    expect(calls).toEqual([]);
  });

  it('keeps install/app routing, missing credentials and budget checks before provider traffic', async () => {
    const calls: string[] = [];
    const reserves: string[] = [];
    const { publicKey, auth } = receiverKeys();
    const origin = 'https://push.example.invalid';
    const install = (id: string): InstallRecord => ({
      id,
      appId: 'dev.doorbell.synthetic',
      alg: 'ES256',
      publicKeyJwk: {},
      createdAt: 0,
    });
    const storage = {
      getInstall: async (id: string) => install(id),
      getPushTarget: async () => undefined,
      reserveWake: async (id: string) => {
        reserves.push(id);
        return reserves.filter((value) => value === id).length === 1;
      },
    };
    const wake = wakeDispatcher(
      {
        unifiedPush: { origins: [origin] },
        recipients: [
          {
            installId: 'in_match',
            appId: install('').appId,
            provider: 'unifiedpush',
            endpoint: `${origin}/allowed`,
            p256dh: publicKey.toString('base64url'),
            auth: auth.toString('base64url'),
          },
          {
            installId: 'in_other',
            appId: 'dev.other.app',
            provider: 'unifiedpush',
            endpoint: `${origin}/other`,
            p256dh: publicKey.toString('base64url'),
            auth: auth.toString('base64url'),
          },
          { installId: 'in_no_profile', appId: install('').appId, provider: 'fcm', token: 'unused' },
        ],
      },
      storage,
      {
        fetch: async (url) => {
          calls.push(url);
          return new Response(null, { status: 201 });
        },
      },
    );
    const signal = new AbortController().signal;
    for (const id of ['in_unknown', 'in_other', 'in_no_profile'])
      expect(await wake(id, signal)).toBe('skipped');
    expect(await wake('in_match', signal)).toBe('accepted');
    expect(await wake('in_match', signal)).toBe('skipped');
    expect(reserves).toEqual(['in_match', 'in_match']);
    expect(calls).toEqual([`${origin}/allowed`]);
    expect(wakeFromConfig(undefined, storage)).toBeUndefined();
    expect(() => wakeFromConfig('synthetic-malformed-config', storage)).toThrow(
      /^Invalid DOORBELL_WAKE_CONFIG$/,
    );
  });
});
