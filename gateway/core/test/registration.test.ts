import { describe, expect, it } from 'vitest';
import {
  FakeApp,
  fetchChallenge,
  newKey,
  postInstall,
  register,
  registrationBody,
  testGateway,
} from './helpers.ts';

type TestGateway = ReturnType<typeof testGateway>['gw'];
const DAY = 86_400_000;

/** A gateway with a controllable clock. */
function clocked(extra: Parameters<typeof testGateway>[0] = {}) {
  const clock = { now: Date.parse('2026-11-25T10:00:00Z') };
  return { ...testGateway({ now: () => clock.now, ...extra }), clock };
}

async function error(res: Response) {
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}

async function openRegister(gw: TestGateway, ip: string, appId?: string) {
  const key = await newKey();
  return postInstall(gw, await registrationBody(gw, key, { ip, ...(appId && { appId }) }), ip);
}

describe('install registration: invite mode (default)', () => {
  it('needs a valid single-use invite', async () => {
    const { gw } = testGateway();
    expect(gw.registration).toBe('invite');
    const { invite } = await gw.createInvite();
    const first = await postInstall(gw, await registrationBody(gw, await newKey(), { invite }));
    expect(first.status).toBe(201);
    const json = (await first.json()) as { connectorUrl: string; tunnelUrl: string; installId: string };
    expect(json.connectorUrl).toBe(`https://gw.test/i/${json.installId}/mcp`);
    expect(json.tunnelUrl).toBe(`wss://gw.test/t/${json.installId}`);

    const reused = await postInstall(gw, await registrationBody(gw, await newKey(), { invite }));
    expect(await error(reused)).toEqual({ status: 403, error: 'invalid_invite' });
    const madeUp = await postInstall(
      gw,
      await registrationBody(gw, await newKey(), { invite: 'inv_madeup' }),
    );
    expect(await error(madeUp)).toEqual({ status: 403, error: 'invalid_invite' });
    const none = await postInstall(gw, await registrationBody(gw, await newKey()));
    expect(await error(none)).toEqual({ status: 403, error: 'invite_required' });
  });

  it('expired invites are refused', async () => {
    const { gw } = testGateway();
    const { invite } = await gw.createInvite(-1);
    const res = await postInstall(gw, await registrationBody(gw, await newKey(), { invite }));
    expect(await error(res)).toEqual({ status: 403, error: 'invalid_invite' });
  });

  it('a failed proof of possession does not use up the invite', async () => {
    const { gw } = testGateway();
    const { invite } = await gw.createInvite();
    const key = await newKey();
    const other = await newKey();
    const forged = await registrationBody(gw, key, { invite, signer: other.pair.privateKey });
    expect(await error(await postInstall(gw, forged))).toEqual({ status: 403, error: 'invalid_signature' });
    expect((await postInstall(gw, await registrationBody(gw, key, { invite }))).status).toBe(201);
  });

  it('refuses private keys, wrong curves and bad app ids', async () => {
    const { gw } = testGateway();
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ])) as CryptoKeyPair;
    const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const { invite } = await gw.createInvite();
    const body = await registrationBody(gw, await newKey(), { invite });
    expect((await postInstall(gw, { ...body, publicKeyJwk: priv })).status).toBe(400);
    expect(
      (await postInstall(gw, { ...body, publicKeyJwk: { kty: 'EC', crv: 'P-384', x: 'a', y: 'b' } })).status,
    ).toBe(400);
    expect((await postInstall(gw, { ...body, appId: 'Not An Id' })).status).toBe(400);
    const { challenge: _c, ...withoutChallenge } = body;
    expect(await error(await postInstall(gw, withoutChallenge))).toEqual({
      status: 400,
      error: 'invalid_request',
    });
  });

  it('admin invites need the admin secret', async () => {
    const { gw } = testGateway();
    const bad = await gw.app.request('/v1/admin/invites', {
      method: 'POST',
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.status).toBe(401);
    const ok = await gw.app.request('/v1/admin/invites', {
      method: 'POST',
      headers: { authorization: 'Bearer admin-secret-for-tests-only-0123456789' },
      body: '{}',
    });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { invite: string }).invite).toMatch(/^inv_/);
  });

  it('without dev tokens the connector refuses every bearer token', async () => {
    const { gw } = testGateway({ devTokens: false });
    const { invite } = await gw.createInvite();
    const res = await postInstall(gw, await registrationBody(gw, await newKey(), { invite }));
    const json = (await res.json()) as { installId: string; devToken?: string };
    expect(json.devToken).toBeUndefined();
    const call = await gw.app.request(`/i/${json.installId}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer anything123' },
      body: '{}',
    });
    expect(call.status).toBe(401);
  });
});

describe('install registration: proof of possession (both modes)', () => {
  it('the challenge reports the registration mode', async () => {
    const { gw } = testGateway({ registration: 'open' });
    const res = await fetchChallenge(gw);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { challenge: string; expiresAt: number; registration: string };
    expect(body.challenge).toMatch(/^rch_/);
    expect(body.registration).toBe('open');
  });

  it('a replayed registration request is refused (single-use challenge)', async () => {
    const { gw, logs } = testGateway({ registration: 'open' });
    const body = await registrationBody(gw, await newKey(), { ip: '198.51.100.1' });
    expect((await postInstall(gw, body, '198.51.100.1')).status).toBe(201);
    expect(await error(await postInstall(gw, body, '198.51.100.1'))).toEqual({
      status: 403,
      error: 'invalid_challenge',
    });
    expect(logs.some((l) => l.e.event === 'install.refused' && l.e.reason === 'invalid_challenge')).toBe(
      true,
    );
  });

  it('refuses a signature from a key other than the one being registered', async () => {
    const { gw } = testGateway({ registration: 'open' });
    const body = await registrationBody(gw, await newKey(), { signer: (await newKey()).pair.privateKey });
    expect(await error(await postInstall(gw, body))).toEqual({ status: 403, error: 'invalid_signature' });
  });

  it('refuses a signature made for another gateway or another app ID', async () => {
    const { gw } = testGateway({ registration: 'open' });
    const key = await newKey();
    const elsewhere = await registrationBody(gw, key, { issuer: 'https://other-gateway.example' });
    expect(await error(await postInstall(gw, elsewhere))).toEqual({
      status: 403,
      error: 'invalid_signature',
    });
    const signed = await registrationBody(gw, key);
    expect(await error(await postInstall(gw, { ...signed, appId: 'dev.doorbell.other' }))).toEqual({
      status: 403,
      error: 'invalid_signature',
    });
  });

  it('refuses unknown and expired challenges', async () => {
    const { gw, clock } = clocked({ registration: 'open' });
    const body = await registrationBody(gw, await newKey());
    expect(await error(await postInstall(gw, { ...body, challenge: 'rch_madeup' }))).toEqual({
      status: 403,
      error: 'invalid_challenge',
    });
    clock.now += 5 * 60_000 + 1;
    expect(await error(await postInstall(gw, body))).toEqual({ status: 403, error: 'invalid_challenge' });
  });
});

describe('install registration: open mode', () => {
  it('registers without an invite, and ignores one if sent', async () => {
    const { gw } = testGateway({ registration: 'open' });
    expect((await openRegister(gw, '198.51.100.1')).status).toBe(201);
    const withInvite = await registrationBody(gw, await newKey(), { invite: 'inv_stale' });
    expect((await postInstall(gw, withInvite)).status).toBe(201);
  });

  it('limits registrations per client IP per hour', async () => {
    const { gw, clock, logs } = clocked({ registration: 'open', registrationLimits: { perIpPerHour: 3 } });
    for (let i = 0; i < 3; i++) expect((await openRegister(gw, '198.51.100.7')).status).toBe(201);
    const limited = await openRegister(gw, '198.51.100.7');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('3600');
    expect(logs.some((l) => l.e.event === 'install.refused' && l.e.status === 429)).toBe(true);
    expect((await openRegister(gw, '203.0.113.9')).status).toBe(201); // another client is unaffected
    clock.now += 3_600_000; // next window
    expect((await openRegister(gw, '198.51.100.7')).status).toBe(201);
  });

  it('limits registrations per hour across all clients', async () => {
    const { gw } = testGateway({ registration: 'open', registrationLimits: { globalPerHour: 2 } });
    expect((await openRegister(gw, '198.51.100.1')).status).toBe(201);
    expect((await openRegister(gw, '198.51.100.2')).status).toBe(201);
    expect((await openRegister(gw, '198.51.100.3')).status).toBe(429);
  });

  it('limits challenges per client IP', async () => {
    const { gw } = testGateway({ registration: 'open', registrationLimits: { challengesPerIpPerHour: 2 } });
    expect((await fetchChallenge(gw, '198.51.100.1')).status).toBe(201);
    expect((await fetchChallenge(gw, '198.51.100.1')).status).toBe(201);
    expect((await fetchChallenge(gw, '198.51.100.1')).status).toBe(429);
    expect((await fetchChallenge(gw, '198.51.100.2')).status).toBe(201);
  });

  it('clients without a known IP share one bucket', async () => {
    const { gw } = testGateway({
      registration: 'open',
      registrationLimits: { perIpPerHour: 1 },
      clientIp: () => undefined,
    });
    expect((await openRegister(gw, '198.51.100.1')).status).toBe(201);
    expect((await openRegister(gw, '198.51.100.2')).status).toBe(429);
  });

  it('an app-ID allowlist refuses other apps (both modes)', async () => {
    const { gw } = testGateway({ registration: 'open', registrationAppIds: ['dev.doorbell.echo'] });
    expect((await openRegister(gw, '198.51.100.1', 'dev.doorbell.echo')).status).toBe(201);
    expect(await error(await openRegister(gw, '198.51.100.1', 'dev.doorbell.other'))).toEqual({
      status: 403,
      error: 'app_not_allowed',
    });
    const invited = testGateway({ registrationAppIds: ['dev.doorbell.echo'] }).gw;
    const { invite } = await invited.createInvite();
    const body = await registrationBody(invited, await newKey(), { invite, appId: 'dev.doorbell.other' });
    expect(await error(await postInstall(invited, body))).toEqual({ status: 403, error: 'app_not_allowed' });
  });
});

describe('idle-install expiry', () => {
  it('open mode deletes installs idle for 30 days with their catalog, grants and tokens', async () => {
    const { gw, storage, clock, logs } = clocked({ registration: 'open' });
    const reg = await register(gw);
    await storage.putCatalog(reg.installId, { hash: 'h', catalog: {} as never, updatedAt: clock.now });
    await storage.putGrant({
      grantId: 'g_1',
      installId: reg.installId,
      clientId: 'c',
      clientName: 'Client',
      scopes: ['echo:read'],
      jws: 'x.y.z',
      createdAt: clock.now,
    });
    await storage.putToken('tok-hash', {
      kind: 'access',
      grantId: 'g_1',
      installId: reg.installId,
      clientId: 'c',
      resource: reg.connectorUrl,
      expiresAt: clock.now + DAY * 60,
    });

    clock.now += 29 * DAY;
    expect(await gw.expireIdleInstalls()).toBe(0);
    clock.now += 2 * DAY;
    expect(await gw.expireIdleInstalls()).toBe(1);
    expect(await storage.getInstall(reg.installId)).toBeUndefined();
    expect(await storage.getCatalog(reg.installId)).toBeUndefined();
    expect(await storage.getGrant('g_1')).toBeUndefined();
    expect(await storage.getToken('tok-hash')).toBeUndefined();
    expect(await storage.getDevTokenInstall('anything')).toBeUndefined();
    expect(logs.some((l) => l.e.event === 'install.expired' && l.e.installId === reg.installId)).toBe(true);
  });

  it('a tunnel handshake keeps an install alive, and a live tunnel is never expired', async () => {
    const { gw, clock } = clocked({ registration: 'open' });
    const reg = await register(gw);
    clock.now += 20 * DAY;
    const app = new FakeApp(gw, reg.installId, reg.key.pair);
    await app.connect(); // handshake at day 20
    clock.now += 20 * DAY; // 40 days after registration, 20 after the handshake, still connected
    expect(await gw.expireIdleInstalls()).toBe(0);
    app.conn.onClose();
    clock.now += 11 * DAY; // 31 days after the handshake, now disconnected
    expect(await gw.expireIdleInstalls()).toBe(1);
  });

  it('an expired install gets close code 4404 so the app can register again', async () => {
    const { gw, clock } = clocked({ registration: 'open' });
    const reg = await register(gw);
    clock.now += 31 * DAY;
    await gw.expireIdleInstalls();
    const app = new FakeApp(gw, reg.installId, reg.key.pair);
    await expect(app.connect()).rejects.toThrow('closed 4404');
    expect(app.closed?.code).toBe(4404);
  });

  it('invite mode keeps idle installs unless configured, since a new install would need a new invite', async () => {
    const { gw, clock } = clocked();
    const reg = await register(gw);
    clock.now += 365 * DAY;
    expect(await gw.expireIdleInstalls()).toBe(0);
    expect(await gw.hub.options.storage.getInstall(reg.installId)).toBeDefined();

    const configured = clocked({ idleInstallMs: 7 * DAY });
    await register(configured.gw);
    configured.clock.now += 8 * DAY;
    expect(await configured.gw.expireIdleInstalls()).toBe(1);
  });
});
