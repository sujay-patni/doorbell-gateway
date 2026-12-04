import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, NoOpLog } from 'miniflare';
import {
  b64urlEncode,
  randomId,
  randomBytes,
  registrationMessage,
  SIGNATURE_CONTEXT,
  TUNNEL_SUBPROTOCOL,
  type CallRequest,
  utf8,
} from '@doorbell-mcp/gateway-core';
import {
  echoCatalog,
  echoCatalogHash,
  newKey,
  signGrant,
  signPushUpdate,
} from '../../../core/test/helpers.ts';

const name = 'doorbell-gateway';
const issuer = 'https://doorbell.test';
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
let workerd: Miniflare | undefined;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    target: 'es2023',
    external: ['cloudflare:workers'],
    write: false,
  });

  workerd = new Miniflare(
    convertV4MiniflareOptions({
      name,
      compatibilityDate: '2026-11-25',
      modules: [{ type: 'ESModule', path: entry, contents: bundle.outputFiles[0]!.text }],
      bindings: {
        PUBLIC_URL: issuer,
        REGISTRATION: 'open',
        PAIRING_STORAGE_KEY: b64urlEncode(crypto.getRandomValues(new Uint8Array(32))),
        DOORBELL_WAKE_CONFIG: JSON.stringify({
          fcmProfiles: {
            'dev.doorbell.echo': {
              projectId: 'synthetic-wake-profile',
              clientEmail: 'synthetic@example.invalid',
              privateKey: 'synthetic-not-used',
            },
          },
          enrollmentAppIds: ['dev.doorbell.echo'],
          recipients: [],
        }),
      },
      durableObjects: {
        GATEWAY_REGISTRY: { className: 'GatewayRegistry', useSQLite: true },
        INSTALL_HUBS: { className: 'InstallHub', useSQLite: true },
      },
      log: new NoOpLog(),
      unsafeInspectDurableObjects: true,
    }),
  );
  await workerd.ready;
});

afterAll(async () => {
  await workerd?.dispose();
});

function evictRegistry() {
  return workerd!.unsafeEvictDurableObject(name, 'GatewayRegistry', { name: 'registry' });
}

function challenge(ip?: string) {
  return workerd!.dispatchFetch(`${issuer}/v1/installs/challenge`, {
    method: 'POST',
    headers: ip ? { 'cf-connecting-ip': ip } : undefined,
  });
}

it('persists signed enrollment and rejects its replay after registry eviction', async () => {
  const issued = await challenge('192.0.2.114');
  const { challenge: nonce } = (await issued.json()) as { challenge: string };
  const { installId, key } = await register(nonce, '192.0.2.114');
  const update = (body: string) =>
    workerd!.dispatchFetch(`${issuer}/v1/installs/${installId}/push`, {
      method: 'PUT',
      headers: { 'content-type': 'application/jose', 'cf-connecting-ip': '192.0.2.114' },
      body,
    });
  const signed = (target: object | null) =>
    signPushUpdate(key.pair.privateKey, {
      aud: issuer,
      installId,
      iat: Math.floor(Date.now() / 1000),
      jti: b64urlEncode(randomBytes(16)),
      target,
    });
  const first = await signed({ provider: 'fcm', token: 'synthetic-fcm-registration-token' });
  expect((await update(first)).status).toBe(204);
  await evictRegistry();
  expect((await update(first)).status).toBe(409);
  const cleared = await signed(null);
  expect((await update(cleared)).status).toBe(204);
  await evictRegistry();
  expect((await update(cleared)).status).toBe(409);
});

async function register(issued: string, ip?: string) {
  const key = await newKey();
  const sign = async (message: string) =>
    b64urlEncode(
      new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.pair.privateKey, utf8(message)),
      ),
    );
  const appId = 'dev.doorbell.echo';
  const body = JSON.stringify({
    appId,
    alg: 'ES256',
    publicKeyJwk: key.publicKeyJwk,
    challenge: issued,
    sig: await sign(registrationMessage(issuer, issued, appId, 'ES256', key.publicKeyJwk)),
  });
  const submit = () =>
    workerd!.dispatchFetch(`${issuer}/v1/installs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(ip && { 'cf-connecting-ip': ip }) },
      body,
    });
  const registration = await submit();
  expect(registration.status).toBe(201);
  const { installId } = (await registration.json()) as { installId: string };
  return { installId, key, sign, submit };
}

async function connect() {
  const worker = workerd!;
  const issued = await challenge();
  expect(issued.status).toBe(201);
  const { challenge: nonce } = (await issued.json()) as { challenge: string };
  const { installId, key, sign } = await register(nonce);

  const upgrade = await worker.dispatchFetch(`${issuer}/t/${installId}`, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': TUNNEL_SUBPROTOCOL },
  });
  expect(upgrade.status).toBe(101);
  expect(upgrade.headers.get('sec-websocket-protocol')).toBe(TUNNEL_SUBPROTOCOL);
  const ws = upgrade.webSocket!;
  const receive = () =>
    new Promise<Record<string, unknown>>((resolve) => {
      ws.addEventListener('message', ({ data }) => resolve(JSON.parse(String(data))), { once: true });
    });
  const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify({ v: 1, ...frame }));
  const challenged = receive();
  ws.accept();
  try {
    const frame = await challenged;
    expect(frame['t']).toBe('challenge');
    const sig = await sign([SIGNATURE_CONTEXT, issuer, installId, frame['nonce'], frame['ts']].join('\n'));
    const welcomed = receive();
    send({ t: 'hello', installId, alg: 'ES256', sig, catalogHash: echoCatalogHash });
    expect(await welcomed).toMatchObject({ t: 'welcome', needCatalog: true });

    const published = receive();
    send({ t: 'catalog.publish', hash: echoCatalogHash, catalog: echoCatalog });
    expect(await published).toMatchObject({ t: 'catalog.ack', accepted: true });
    const ready = receive();
    const until = Date.now() + 60_000;
    send({ t: 'accept.set', until });
    send({ t: 'ping', ts: 1 });
    expect(await ready).toMatchObject({ t: 'pong', ts: 1 });
    return { ws, installId, key, receive, send, until };
  } catch (error) {
    ws.close();
    throw error;
  }
}

it('keeps an authenticated socket and its acceptance window across InstallHub eviction', async () => {
  const worker = workerd!;
  const { ws, installId, until, receive, send } = await connect();
  try {
    await worker.unsafeEvictDurableObject(name, 'InstallHub', { name: installId, webSockets: 'hibernate' });
    const namespace = await worker.getDurableObjectNamespace('INSTALL_HUBS');
    const hub = namespace.getByName(installId) as unknown as {
      isConnected(id: string): Promise<boolean>;
      acceptUntil(id: string): Promise<number>;
    };
    expect(await hub.isConnected(installId)).toBe(true);
    expect(await hub.acceptUntil(installId)).toBe(until);
    const resumed = receive();
    send({ t: 'ping', ts: 2 });
    expect(await resumed).toMatchObject({ t: 'pong', ts: 2 });
  } finally {
    ws.close();
  }
});

it('preserves proof-of-possession challenges and hourly limits after Registry eviction', async () => {
  const ip = '192.0.2.10';
  const response = await challenge(ip);
  expect(response.status).toBe(201);
  const issued = (await response.json()) as { challenge: string; registration: string };
  expect(issued.registration).toBe('open');
  await evictRegistry();
  const { submit } = await register(issued.challenge, ip);
  const replay = await submit();
  expect(replay.status).toBe(403);
  expect(await replay.json()).toEqual({ error: 'invalid_challenge' });
  // Nine previous attempts plus one still fit the installation limit.
  for (let i = 2; i < 10; i++) expect((await submit()).status).toBe(403);
  await evictRegistry();
  expect((await submit()).status).toBe(429);

  for (let i = 1; i < 60; i++) expect((await challenge(ip)).status).toBe(201);
  await evictRegistry();
  expect((await challenge(ip)).status).toBe(429);
  expect((await challenge('192.0.2.11')).status).toBe(201);

  const database = await workerd!.unsafeGetDurableObjectStorage(name, 'GatewayRegistry', {
    name: 'registry',
  });
  const rows = await database.exec(
    'SELECT * FROM registration_challenges UNION ALL SELECT bucket, hour FROM registration_limits',
  );
  const serialized = JSON.stringify(rows);
  expect(serialized).not.toContain(issued.challenge);
  expect(serialized).not.toContain(ip);
});

it('continues pending and completed OAuth approval across Registry eviction with encrypted records', async () => {
  const worker = workerd!;
  const { ws, installId, key, receive, send } = await connect();
  try {
    const redirect = 'http://127.0.0.1:53682/callback';
    const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const state = randomId('synthetic_state');
    const resource = `${issuer}/i/${installId}/mcp`;
    const client = await worker.dispatchFetch(`${issuer}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Synthetic agent',
        redirect_uris: [redirect],
        application_type: 'native',
      }),
    });
    expect(client.status).toBe(201);
    const { client_id } = (await client.json()) as { client_id: string };
    const pendingFrame = receive();
    const started = await worker.dispatchFetch(
      `${issuer}/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: redirect,
        resource,
        scope: 'echo:read',
        state,
        code_challenge: b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier)))),
        code_challenge_method: 'S256',
      })}`,
      { redirect: 'manual' },
    );
    expect(started.status).toBe(303);
    const pairUrl = started.headers.get('location')!;
    const pending = await pendingFrame;
    expect(pending['t']).toBe('pair.request');
    const pairId = String(pending['pairId']);
    const statusKey = new URL(pairUrl).pathname.split('/').pop()!;
    expect(statusKey).not.toBe(pairId);

    await evictRegistry();
    const waiting = await worker.dispatchFetch(pairUrl, { redirect: 'manual' });
    expect(waiting.status).toBe(200);
    expect(await waiting.text()).toContain(pending['code']);

    const grantId = randomId('g');
    const grant = await signGrant(key.pair.privateKey, {
      grantId,
      installId,
      pairId,
      clientId: client_id,
      clientName: 'Synthetic agent',
      scopes: ['echo:read'],
      createdAt: Date.now(),
    });
    const approved = receive();
    send({ t: 'pair.result', pairId, approved: true, grant });
    send({ t: 'ping', ts: 3 });
    expect(await approved).toMatchObject({ t: 'pong', ts: 3 });

    await evictRegistry();
    expect((await worker.dispatchFetch(`${issuer}/oauth/pair/${pairId}`)).status).toBe(410);
    const decision = await worker.dispatchFetch(pairUrl, { redirect: 'manual' });
    expect(decision.status).toBe(302);
    const callback = new URL(decision.headers.get('location')!);
    expect(callback.searchParams.get('state')).toBe(state);
    const code = callback.searchParams.get('code')!;
    expect(code).toBeTruthy();
    const token = await worker.dispatchFetch(`${issuer}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id,
        code_verifier: verifier,
        resource,
        redirect_uri: redirect,
      }),
    });
    expect(token.status).toBe(200);
    const { access_token, refresh_token } = (await token.json()) as {
      access_token: string;
      refresh_token: string;
    };
    const database = await worker.unsafeGetDurableObjectStorage(name, 'GatewayRegistry', {
      name: 'registry',
    });
    const rows = await database.exec('SELECT * FROM oauth_pairings');
    expect(rows).toHaveLength(1);
    const serialized = JSON.stringify(rows);
    for (const value of [state, code, pairId, statusKey, pending['code'], access_token, refresh_token]) {
      expect(serialized.includes(String(value))).toBe(false);
    }

    const callFrame = receive();
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 1, b: 2 } },
    });
    const invoke = httpRequest(new URL(`/i/${installId}/mcp`, await worker.ready), {
      method: 'POST',
      agent: false,
      headers: {
        authorization: `Bearer ${access_token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'mcp-protocol-version': '2025-11-25',
      },
    });
    const socketClosed = new Promise<void>((resolve) => {
      invoke.once('socket', (socket) => {
        socket.once('close', () => {
          resolve();
        });
      });
    });
    const disconnected = new Promise<NodeJS.ErrnoException>((resolve) => invoke.once('error', resolve));
    invoke.end(body);
    const call = await callFrame;
    expect(call['t']).toBe('call');
    const cancelled = receive();
    const socket = invoke.socket;
    if (!socket) throw new Error('Expected a TCP socket for the in-flight tool call');
    const abortTime = Date.now();
    // A TCP FIN can leave the client able to receive the response. Reset the
    // connection so this test exercises a client that can no longer receive it.
    socket.resetAndDestroy();
    await socketClosed;
    expect(await disconnected).toMatchObject({ code: 'ECONNRESET' });
    expect(await cancelled).toMatchObject({ t: 'cancel', rid: call['rid'], reason: 'client_gone' });
    expect(Date.now() - abortTime).toBeLessThan(15_000);

    const namespace = await worker.getDurableObjectNamespace('INSTALL_HUBS');
    const hub = namespace.getByName(installId) as unknown as {
      call(id: string, request: string, operation: string): Promise<string>;
    };
    const forwarded = receive();
    const deadline = hub.call(
      installId,
      JSON.stringify({
        deadline: Date.now() + 350,
        grant: { grantId, clientId: client_id, scopes: ['echo:read'] },
        mcp: {
          protocolVersion: '2025-11-25',
          method: 'tools/call',
          name: 'add',
          params: { name: 'add', arguments: { a: 3, b: 4 } },
        },
      } satisfies CallRequest),
      randomId('op'),
    );
    const secondCall = await forwarded;
    expect(secondCall['t']).toBe('call');
    const expired = receive();
    expect(JSON.parse(await deadline)).toEqual({ outcome: 'unavailable', reason: 'deadline' });
    expect(await expired).toMatchObject({ t: 'cancel', rid: secondCall['rid'], reason: 'deadline' });
  } finally {
    ws.close();
  }
});
