import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  b64urlEncode,
  catalogHash,
  createGateway,
  type Catalog,
  type Gateway,
  type GatewayOptions,
  type LogEvent,
  MemoryStorage,
  PUSH_UPDATE_TYP,
  registrationMessage,
  sha256Hex,
  SIGNATURE_CONTEXT,
  type TunnelConnection,
  utf8,
} from '../src/index.ts';

export const echoCatalog: Catalog = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../spec/fixtures/echo-catalog.json', import.meta.url)), 'utf8'),
);
export const echoCatalogHash = readFileSync(
  fileURLToPath(new URL('../../../spec/fixtures/echo-catalog.sha256', import.meta.url)),
  'utf8',
).trim();

export const ISSUER = 'https://gw.test';

export type Handler = (
  frame: Record<string, unknown>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

/** A gateway on in-memory storage with captured logs. */
export function testGateway(extra: Partial<GatewayOptions> = {}) {
  const logs: { level: string; e: LogEvent }[] = [];
  const storage = new MemoryStorage();
  const gw = createGateway({
    publicUrl: ISSUER,
    storage,
    logger: (level, e) => logs.push({ level, e }),
    adminSecret: 'admin-secret-for-tests-only-0123456789',
    devTokens: true,
    wakeHoldMs: 50,
    clientIp: testClientIp,
    ...extra,
  });
  return { gw, storage, logs };
}

export async function newKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
}

export async function signPushUpdate(key: CryptoKey, claims: object, type = PUSH_UPDATE_TYP) {
  const encode = (value: object) => b64urlEncode(utf8(JSON.stringify(value)));
  const input = `${encode({ alg: 'ES256', typ: type })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(input));
  return `${input}.${b64urlEncode(new Uint8Array(signature))}`;
}

/** Fetches a registration challenge (optionally as a given client IP, see `testClientIp`). */
export async function fetchChallenge(gw: Gateway, ip?: string) {
  return gw.app.request('/v1/installs/challenge', {
    method: 'POST',
    ...(ip && { headers: { 'x-test-ip': ip } }),
  });
}

/** The client IP the test gateways read for rate limits. */
export const testClientIp = (c: { req: { header(name: string): string | undefined } }) =>
  c.req.header('x-test-ip');

/** A complete, signed registration request body: challenge plus proof of possession of `key`. */
export async function registrationBody(
  gw: Gateway,
  key: Awaited<ReturnType<typeof newKey>>,
  opts: { appId?: string; invite?: string; ip?: string; issuer?: string; signer?: CryptoKey } = {},
) {
  const res = await fetchChallenge(gw, opts.ip);
  if (res.status !== 201) throw new Error(`challenge ${res.status}`);
  const { challenge } = (await res.json()) as { challenge: string };
  const appId = opts.appId ?? 'dev.doorbell.echo';
  const message = registrationMessage(
    opts.issuer ?? gw.publicUrl,
    challenge,
    appId,
    'ES256',
    key.publicKeyJwk,
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      opts.signer ?? key.pair.privateKey,
      utf8(message),
    ),
  );
  return {
    ...(opts.invite && { invite: opts.invite }),
    appId,
    alg: 'ES256',
    publicKeyJwk: key.publicKeyJwk,
    challenge,
    sig: b64urlEncode(sig),
  };
}

export function postInstall(gw: Gateway, body: unknown, ip?: string) {
  return gw.app.request('/v1/installs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(ip && { 'x-test-ip': ip }) },
    body: JSON.stringify(body),
  });
}

export async function register(gw: Gateway, key?: Awaited<ReturnType<typeof newKey>>) {
  const k = key ?? (await newKey());
  const invite = gw.registration === 'invite' ? (await gw.createInvite()).invite : undefined;
  const res = await postInstall(gw, await registrationBody(gw, k, { ...(invite && { invite }) }));
  if (res.status !== 201) throw new Error(`register ${res.status}`);
  const body = (await res.json()) as { installId: string; devToken: string; connectorUrl: string };
  return { ...body, key: k };
}

/** A minimal app speaking tunnel/1 in TypeScript, connected to the hub through an in-memory socket. */
export class FakeApp {
  readonly received: Record<string, unknown>[] = [];
  closed: { code: number; reason: string } | undefined;
  /** Decides pairing requests; default: approve every requested scope. */
  onPair: (
    frame: Record<string, unknown>,
  ) => { approved: boolean; scopes?: string[]; tamper?: 'scopes' | 'client' } | undefined = () => ({
    approved: true,
  });
  /** Signed grants this fake phone holds (compact JWS). */
  grants: string[] = [];
  grantIds: string[] = [];
  conn!: TunnelConnection;
  private ready!: Promise<void>;
  handler: Handler = (f) => ({
    outcome: 'result',
    result: { content: [], structuredContent: f['mcp'], isError: false },
  });

  private readonly gw: Gateway;
  private readonly installId: string;
  private readonly key: CryptoKeyPair;
  private readonly opts: { catalog?: unknown; hash?: string; issuer?: string; badSignature?: boolean };

  constructor(
    gw: Gateway,
    installId: string,
    key: CryptoKeyPair,
    opts: { catalog?: unknown; hash?: string; issuer?: string; badSignature?: boolean } = {},
  ) {
    this.gw = gw;
    this.installId = installId;
    this.key = key;
    this.opts = opts;
  }

  async connect(): Promise<void> {
    let resolveReady!: () => void;
    let rejectReady!: (e: Error) => void;
    this.ready = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const catalog = this.opts.catalog ?? echoCatalog;
    const hash = this.opts.hash ?? (await catalogHash(catalog));
    this.conn = this.gw.hub.open(this.installId, {
      send: (text) => {
        queueMicrotask(() => void this.onFrame(JSON.parse(text), catalog, hash, resolveReady, rejectReady));
      },
      close: (code, reason) => {
        this.closed = { code, reason };
        rejectReady(new Error(`closed ${code}`));
      },
    });
    return this.ready;
  }

  send(frame: Record<string, unknown>): Promise<void> {
    return this.conn.onMessage(JSON.stringify(frame));
  }

  private async onFrame(
    f: Record<string, unknown>,
    catalog: unknown,
    hash: string,
    resolve: () => void,
    reject: (e: Error) => void,
  ) {
    this.received.push(f);
    switch (f['t']) {
      case 'challenge': {
        const message = [
          SIGNATURE_CONTEXT,
          this.opts.issuer ?? f['gw'],
          this.installId,
          f['nonce'],
          f['ts'],
        ].join('\n');
        let sig = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key.privateKey, utf8(message)),
        );
        if (this.opts.badSignature) sig = sig.map((b, i) => (i === 5 ? b ^ 1 : b));
        await this.send({
          v: 1,
          t: 'hello',
          installId: this.installId,
          alg: 'ES256',
          sig: b64urlEncode(sig),
          sdk: { name: 'fake', version: '0' },
          app: { id: 'dev.doorbell.echo', version: '0' },
          mcpVersions: ['2026-07-28'],
          catalogHash: hash,
          grantsHash: await grantsHashOf(this.grantIds),
        });
        break;
      }
      case 'welcome':
        if (f['needGrants']) await this.send({ v: 1, t: 'grant.sync', grants: this.grants });
        if (f['needCatalog']) await this.send({ v: 1, t: 'catalog.publish', hash, catalog });
        else resolve();
        break;
      case 'catalog.ack':
        if (f['accepted']) resolve();
        else reject(new Error(`catalog rejected: ${JSON.stringify(f['problems'])}`));
        break;
      case 'pair.request': {
        const decision = this.onPair(f);
        if (!decision) break; // the user has not decided yet
        if (!decision.approved) {
          await this.send({ v: 1, t: 'pair.result', pairId: f['pairId'], approved: false });
          break;
        }
        const client = f['client'] as { clientId: string; name: string };
        const grantId = `g_${b64urlEncode(crypto.getRandomValues(new Uint8Array(12)))}`;
        const jws = await signGrant(this.key.privateKey, {
          grantId,
          installId: this.installId,
          clientId: decision.tamper === 'client' ? 'https://evil.example/client' : client.clientId,
          clientName: client.name,
          scopes:
            decision.tamper === 'scopes'
              ? ['echo:write', 'echo:admin']
              : (decision.scopes ?? (f['scopes'] as string[])),
          createdAt: Date.now(),
          pairId: f['pairId'],
        });
        this.grants.push(jws);
        this.grantIds.push(grantId);
        await this.send({ v: 1, t: 'pair.result', pairId: f['pairId'], approved: true, grant: jws });
        break;
      }
      case 'call': {
        const out = await this.handler(f);
        if (out['skip']) break;
        await this.send({ v: 1, t: 'result', rid: f['rid'], ...out });
        break;
      }
    }
  }
}

export const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
};

/** Sends a modern (2026-07-28) request with correct mirrored headers. */
export function modern(
  gw: Gateway,
  installId: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
  id: number | string | null = 1,
) {
  const name = method === 'resources/read' ? params['uri'] : params['name'];
  return gw.app.request(`/i/${installId}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' && { 'mcp-name': name }),
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(id !== null && { id }),
      method,
      params: { ...params, _meta: MODERN_META },
    }),
  });
}

/** Sends a legacy-era request (after `initialize`), version in the header only. */
export function legacy(
  gw: Gateway,
  installId: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  version = '2025-11-25',
) {
  return gw.app.request(`/i/${installId}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'mcp-protocol-version': version,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  });
}

export async function signGrant(key: CryptoKey, payload: Record<string, unknown>): Promise<string> {
  const enc = (v: unknown) => b64urlEncode(utf8(JSON.stringify(v)));
  const input = `${enc({ alg: 'ES256', typ: 'doorbell-grant+jws' })}.${enc(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

export async function grantsHashOf(ids: string[]): Promise<string> {
  return `sha256:${await sha256Hex([...ids].sort().join('\n'))}`;
}
