import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  b64urlEncode,
  createWakeService,
  PUSH_UPDATES_PER_HOUR,
  randomBytes,
  randomId,
  type LogEvent,
  type PushTarget,
} from '@doorbell-mcp/gateway-core';
import { expect, it } from 'vitest';
import { newKey, register, signPushUpdate } from '../../../core/test/helpers.ts';
import { SqliteStorage, startNodeGateway, type NodeGateway } from '../src/index.ts';

const issuer = 'http://localhost';
const appId = 'dev.doorbell.echo';
const distributor = 'https://distributor.example.invalid';
const prefix = `${distributor}/subscriptions/`;
const nowAt = 1_800_000_000_000;
const jti = () => b64urlEncode(randomBytes(16));

it('authenticates, rotates and clears an install’s durable push target without resetting the wake budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doorbell-push-'));
  const file = join(dir, 'gateway.sqlite');
  let storage = new SqliteStorage(file);
  let gateway: NodeGateway | undefined;
  let now = nowAt;
  const received: string[] = [];
  const logs: LogEvent[] = [];
  const record = (_level: string, event: LogEvent) => logs.push(event);
  const receiver = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const push = {
    provider: 'unifiedpush',
    endpoint: `${prefix}synthetic-opaque-one`,
    p256dh: b64urlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', receiver.publicKey))),
    auth: b64urlEncode(randomBytes(16)),
  } satisfies PushTarget;
  try {
    const config = {
      enrollmentAppIds: [appId],
      unifiedPush: { origins: [distributor], enrollmentPrefixes: [prefix] },
      recipients: [],
    };
    const start = () => {
      const wakeService = createWakeService(config, storage, {
        now: () => now,
        logger: record,
        fetch: async (url, options) => {
          expect(options.redirect).toBe('error');
          received.push(url);
          return new Response(null, { status: 201 });
        },
      });
      return startNodeGateway({
        ...wakeService,
        port: 0,
        storage,
        now: () => now,
        publicUrl: issuer,
        registration: 'open',
        idleInstallMs: 0,
        logger: record,
      }).then((node) => ({ node, wake: wakeService.wake }));
    };
    const first = await start();
    gateway = first.node;
    const { installId, key } = await register(gateway.gateway);
    const other = await newKey();
    const claims = (target: unknown, extra: object = {}) => ({
      aud: issuer,
      installId,
      iat: Math.floor(now / 1000),
      jti: jti(),
      target,
      ...extra,
    });
    const signer = key.pair.privateKey;
    const update = (body: string, contentType = 'application/jose') =>
      fetch(`http://127.0.0.1:${gateway!.port}/v1/installs/${installId}/push`, {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body,
      });
    const admitted = await signPushUpdate(signer, claims(push));
    const submit = async (target: unknown, extra: object = {}) =>
      (await update(await signPushUpdate(signer, claims(target, extra)))).status;

    expect((await update(admitted, 'text/plain')).status).toBe(415);
    expect((await update('x'.repeat(8193))).status).toBe(413);
    expect((await update(await signPushUpdate(other.pair.privateKey, claims(push)))).status).toBe(403);
    expect((await update(await signPushUpdate(signer, claims(push), 'doorbell-grant+jws'))).status).toBe(403);
    expect(await submit(push, { aud: 'https://other.example.invalid' })).toBe(403);
    expect(await submit(push, { installId: randomId('in') })).toBe(403);
    expect(await submit(push, { iat: now / 1000 - 61 })).toBe(403);
    expect(await submit(push, { iat: now / 1000 + 6 })).toBe(403);
    expect(await submit({ ...push, extra: 'field' })).toBe(400);
    expect(await submit({ ...push, p256dh: 'A'.repeat(87) })).toBe(400);
    expect(await submit({ provider: 'fcm', token: 'no-operator-profile' })).toBe(403);
    for (const endpoint of [
      `${distributor}/other-control-path`,
      `${prefix}synthetic%2fother`,
      `${prefix}synthetic?other=x`,
      `${prefix}../other`,
      'https://other.example.invalid/subscriptions/opaque',
    ]) {
      expect(await submit({ ...push, endpoint })).toBe(403);
    }
    expect(await storage.getPushTarget(installId)).toBeUndefined();

    const concurrent = await Promise.all([update(admitted), update(admitted)]);
    expect(concurrent.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await storage.getPushTarget(installId)).toEqual(push);
    const signal = new AbortController().signal;
    expect(await first.wake(installId, signal)).toBe('accepted');

    await gateway.close();
    storage.close();
    storage = new SqliteStorage(file);
    const reopened = await start();
    gateway = reopened.node;
    expect((await update(admitted)).status).toBe(409);
    expect(await storage.getPushTarget(installId)).toEqual(push);
    expect(await submit({ ...push, endpoint: `${prefix}synthetic-opaque-two` })).toBe(204);
    expect(await reopened.wake(installId, signal)).toBe('skipped');
    now += 15_000;
    expect(await reopened.wake(installId, signal)).toBe('accepted');
    expect(await submit(null)).toBe(204);
    expect(await storage.getPushTarget(installId)).toBeNull();
    expect(await submit(push, { iat: now / 1000 - 1 })).toBe(409);
    expect(await storage.getPushTarget(installId)).toBeNull();
    now += 15_000;
    expect(await reopened.wake(installId, signal)).toBe('skipped');
    expect(received).toEqual([push.endpoint, `${prefix}synthetic-opaque-two`]);

    for (let i = 3; i < PUSH_UPDATES_PER_HOUR; i++) expect(await submit(null)).toBe(204);
    expect(await submit(push)).toBe(429);
    expect(await storage.getPushTarget(installId)).toBeNull();
    now += 3_600_000;
    expect(await submit(push)).toBe(204);
    expect(JSON.stringify(logs)).not.toMatch(/synthetic-opaque|no-operator-profile/);
    await storage.deleteInstall(installId);
    expect(await storage.getPushTarget(installId)).toBeUndefined();
    expect(await submit(push)).toBe(404);
  } finally {
    await gateway?.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
