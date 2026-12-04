import { describe, expect, it } from 'vitest';
import {
  b64urlEncode,
  isInternalHost,
  isSafeDocumentUrl,
  parseClientDocument,
  redirectMatches,
  utf8,
} from '../src/index.ts';
import { FakeApp, ISSUER, register, testGateway } from './helpers.ts';

const REDIRECT = 'https://client.example/callback';

async function pkce() {
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))));
  return { verifier, challenge };
}

async function setup(extra = {}) {
  const t = testGateway(extra);
  const reg = await register(t.gw);
  const app = new FakeApp(t.gw, reg.installId, reg.key.pair);
  await app.connect();
  await app.send({ v: 1, t: 'accept.set', until: Date.now() + 60_000 });
  const resource = `${ISSUER}/i/${reg.installId}/mcp`;
  return { ...t, reg, app, resource };
}

async function dcr(gw: ReturnType<typeof testGateway>['gw'], redirect = REDIRECT) {
  const res = await gw.app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: 'Test Agent', application_type: 'web' }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Runs the browser part: authorize, then follow the pairing page until it redirects back. */
async function authorize(
  gw: ReturnType<typeof testGateway>['gw'],
  params: Record<string, string>,
): Promise<{ status: number; location?: URL; html?: string }> {
  const res = await gw.app.request(`/oauth/authorize?${new URLSearchParams(params)}`);
  if (res.status !== 303) {
    const loc = res.headers.get('location');
    return loc
      ? { status: res.status, location: new URL(loc) }
      : { status: res.status, html: await res.text() };
  }
  const pairUrl = new URL(res.headers.get('location')!);
  for (let i = 0; i < 50; i++) {
    const p = await gw.app.request(pairUrl.pathname);
    if (p.status === 302) return { status: 302, location: new URL(p.headers.get('location')!) };
    if (p.status !== 200) return { status: p.status, html: await p.text() };
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('pairing never completed');
}

async function token(gw: ReturnType<typeof testGateway>['gw'], body: Record<string, string>) {
  const res = await gw.app.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string>, headers: res.headers };
}

async function connect(s: Awaited<ReturnType<typeof setup>>, scope?: string) {
  const clientId = await dcr(s.gw);
  const { verifier, challenge } = await pkce();
  const auth = await authorize(s.gw, {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: s.resource,
    ...(scope && { scope }),
  });
  const code = auth.location!.searchParams.get('code')!;
  const t = await token(s.gw, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: s.resource,
  });
  return { clientId, auth, code, verifier, t };
}

function mcp(s: Awaited<ReturnType<typeof setup>>, accessToken: string, method = 'tools/list', params = {}) {
  return s.gw.app.request(`/i/${s.reg.installId}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('discovery metadata', () => {
  it('serves RFC 8414 metadata with CIMD, iss and S256', async () => {
    const { gw } = testGateway();
    const m = (await (await gw.app.request('/.well-known/oauth-authorization-server')).json()) as Record<
      string,
      unknown
    >;
    expect(m['issuer']).toBe(ISSUER);
    expect(m['code_challenge_methods_supported']).toEqual(['S256']);
    expect(m['client_id_metadata_document_supported']).toBe(true);
    expect(m['authorization_response_iss_parameter_supported']).toBe(true);
    expect(m['registration_endpoint']).toBe(`${ISSUER}/oauth/register`);
  });

  it('serves RFC 9728 metadata per connector and points 401s at it', async () => {
    const s = await setup();
    const prm = (await (
      await s.gw.app.request(`/.well-known/oauth-protected-resource/i/${s.reg.installId}/mcp`)
    ).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({
      resource: s.resource,
      authorization_servers: [ISSUER],
      scopes_supported: ['echo:read', 'echo:write'],
    });
    const res = await s.gw.app.request(`/i/${s.reg.installId}/mcp`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/i/${s.reg.installId}/mcp"`,
    );
  });
});

describe('authorization with pairing on the phone', () => {
  it('completes the flow: DCR → authorize → phone approves → code with iss → tokens → MCP call', async () => {
    const s = await setup();
    let request: Record<string, unknown> | undefined;
    s.app.onPair = (f) => {
      request = f;
      return { approved: true, scopes: ['echo:read'] };
    };
    const { auth, t } = await connect(s);
    expect(request?.['code']).toMatch(/^[A-Z]+-\d{2}$/);
    expect((request?.['client'] as { name: string }).name).toBe('Test Agent');
    expect(auth.location!.origin + auth.location!.pathname).toBe(REDIRECT);
    expect(auth.location!.searchParams.get('state')).toBe('xyz');
    expect(auth.location!.searchParams.get('iss')).toBe(ISSUER);
    expect(t.status).toBe(200);
    expect(t.headers.get('cache-control')).toBe('no-store');
    expect(t.body['token_type']).toBe('Bearer');
    expect(t.body['scope']).toBe('echo:read');

    // The approved scope limits what the agent sees, and every call names the grant.
    const list = (await (await mcp(s, t.body['access_token']!)).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((x) => x.name)).not.toContain('set_greeting');
    await mcp(s, t.body['access_token']!, 'tools/call', { name: 'add', arguments: { a: 1, b: 2 } });
    const call = s.app.received.find((f) => f['t'] === 'call')!;
    expect((call['grant'] as { grantId: string; scopes: string[] }).scopes).toEqual(['echo:read']);
    expect((call['grant'] as { grantId: string }).grantId).toBe(s.app.grantIds[0]);
  });

  it('shows the matching code on the waiting page, with no scripts', async () => {
    const s = await setup();
    const clientId = await dcr(s.gw);
    const { challenge } = await pkce();
    let seen = '';
    s.app.onPair = (f) => {
      seen = String(f['code']);
      return undefined;
    };
    const res = await s.gw.app.request(
      `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource: s.resource })}`,
    );
    await new Promise((r) => setTimeout(r, 0));
    const page = await s.gw.app.request(new URL(res.headers.get('location')!).pathname);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(seen).toMatch(/^[A-Z]+-\d{2}$/);
    expect(html).toContain(seen);
    expect(html).toContain('Test Agent');
    expect(html).not.toContain('<script');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
  });

  it('refuses to pair while "Accept new connection" is off, without asking the phone', async () => {
    const s = await setup();
    await s.app.send({ v: 1, t: 'accept.set', until: 0 });
    const clientId = await dcr(s.gw);
    const { challenge } = await pkce();
    const r = await authorize(s.gw, {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: s.resource,
    });
    expect(r.html).toContain('Accept new connection');
    expect(s.app.received.some((f) => f['t'] === 'pair.request')).toBe(false);
  });

  it('a rejection on the phone redirects with access_denied', async () => {
    const s = await setup();
    s.app.onPair = () => ({ approved: false });
    const clientId = await dcr(s.gw);
    const { challenge } = await pkce();
    const r = await authorize(s.gw, {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's1',
      resource: s.resource,
    });
    expect(r.location!.searchParams.get('error')).toBe('access_denied');
    expect(r.location!.searchParams.get('state')).toBe('s1');
    expect(r.location!.searchParams.get('iss')).toBe(ISSUER);
  });

  it.each(['scopes', 'client'] as const)(
    'rejects a grant whose %s differ from the request',
    async (tamper) => {
      const s = await setup();
      s.app.onPair = () => ({ approved: true, tamper });
      const clientId = await dcr(s.gw);
      const { challenge } = await pkce();
      const r = await authorize(s.gw, {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'echo:read',
        resource: s.resource,
      });
      expect(r.location!.searchParams.get('error')).toBe('access_denied');
      expect(await s.storage.listGrants(s.reg.installId)).toEqual([]);
    },
  );

  it('never redirects to an unregistered redirect URI; loopback redirects may change port', async () => {
    const s = await setup();
    const clientId = await dcr(s.gw);
    const { challenge } = await pkce();
    const base = {
      response_type: 'code',
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: s.resource,
    };
    const bad = await s.gw.app.request(
      `/oauth/authorize?${new URLSearchParams({ ...base, redirect_uri: 'https://evil.example/cb' })}`,
    );
    expect(bad.status).toBe(400);
    expect(bad.headers.get('location')).toBeNull();
    expect(redirectMatches(['http://127.0.0.1:3000/cb'], 'http://127.0.0.1:51123/cb')).toBe(true);
    expect(redirectMatches(['http://127.0.0.1:3000/cb'], 'http://127.0.0.1:51123/other')).toBe(false);
    expect(redirectMatches(['https://a.example/cb'], 'https://a.example:444/cb')).toBe(false);
  });

  it('requires PKCE S256 and a known resource', async () => {
    const s = await setup();
    const clientId = await dcr(s.gw);
    const base = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, resource: s.resource };
    const plain = await authorize(s.gw, {
      ...base,
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'plain',
    });
    expect(plain.location!.searchParams.get('error')).toBe('invalid_request');
    const { challenge } = await pkce();
    const wrong = await authorize(s.gw, {
      ...base,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${ISSUER}/i/in_nope_nope_nope/mcp`,
    });
    expect(wrong.location!.searchParams.get('error')).toBe('invalid_target');
  });
});

describe('token endpoint', () => {
  it('refuses a wrong PKCE verifier, and a replayed code revokes the connection', async () => {
    const s = await setup();
    const { clientId, code, verifier, t } = await connect(s);
    expect(t.status).toBe(200);
    const replay = await token(s.gw, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(replay.body['error']).toBe('invalid_grant');
    expect((await mcp(s, t.body['access_token']!)).status).toBe(401);
    expect(s.app.received.some((f) => f['t'] === 'grant.sync')).toBe(true);

    const s2 = await setup();
    const c2 = await dcr(s2.gw);
    const p = await pkce();
    const a2 = await authorize(s2.gw, {
      response_type: 'code',
      client_id: c2,
      redirect_uri: REDIRECT,
      code_challenge: p.challenge,
      code_challenge_method: 'S256',
      resource: s2.resource,
    });
    const bad = await token(s2.gw, {
      grant_type: 'authorization_code',
      code: a2.location!.searchParams.get('code')!,
      redirect_uri: REDIRECT,
      client_id: c2,
      code_verifier: (await pkce()).verifier,
    });
    expect(bad.body['error']).toBe('invalid_grant');
  });

  it('rotates refresh tokens; reusing an old one revokes the connection', async () => {
    const s = await setup();
    const { clientId, t } = await connect(s);
    const r1 = await token(s.gw, {
      grant_type: 'refresh_token',
      refresh_token: t.body['refresh_token']!,
      client_id: clientId,
    });
    expect(r1.status).toBe(200);
    expect(r1.body['refresh_token']).not.toBe(t.body['refresh_token']);
    expect((await mcp(s, r1.body['access_token']!)).status).toBe(200);
    const reuse = await token(s.gw, {
      grant_type: 'refresh_token',
      refresh_token: t.body['refresh_token']!,
      client_id: clientId,
    });
    expect(reuse.body['error']).toBe('invalid_grant');
    expect((await mcp(s, r1.body['access_token']!)).status).toBe(401);
    const r2 = await token(s.gw, {
      grant_type: 'refresh_token',
      refresh_token: r1.body['refresh_token']!,
      client_id: clientId,
    });
    expect(r2.body['error']).toBe('invalid_grant');
  });

  it('expired access tokens are refused', async () => {
    const s = await setup({ accessTokenTtlMs: 1 });
    const { t } = await connect(s);
    await new Promise((r) => setTimeout(r, 5));
    expect((await mcp(s, t.body['access_token']!)).status).toBe(401);
  });

  it('tokens work only for their own connector', async () => {
    const s = await setup();
    const { t } = await connect(s);
    const other = await register(s.gw);
    const res = await s.gw.app.request(`/i/${other.installId}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.body['access_token']}` },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('client revocation of a refresh token revokes the connection and tells the phone', async () => {
    const s = await setup();
    const { t } = await connect(s);
    const res = await s.gw.app.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: t.body['refresh_token']! }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await mcp(s, t.body['access_token']!)).status).toBe(401);
    expect(s.app.received.find((f) => f['t'] === 'grant.sync')!['revoked']).toEqual([s.app.grantIds[0]]);
  });
});

describe('the phone is the authority', () => {
  it('revoking on the phone stops access at once', async () => {
    const s = await setup();
    const { t } = await connect(s);
    expect((await mcp(s, t.body['access_token']!)).status).toBe(200);
    await s.app.send({ v: 1, t: 'grant.sync', revoked: [s.app.grantIds[0]] });
    expect((await mcp(s, t.body['access_token']!)).status).toBe(401);
  });

  it('on reconnect, grants the phone no longer holds are revoked at the gateway', async () => {
    const s = await setup();
    const { t } = await connect(s);
    s.app.conn.terminate(1000, 'restart');
    const phoneLostGrant = new FakeApp(s.gw, s.reg.installId, s.reg.key.pair);
    await phoneLostGrant.connect(); // holds no grants → grantsHash differs → needGrants → sync empty set
    await new Promise((r) => setTimeout(r, 10));
    expect(phoneLostGrant.received.find((f) => f['t'] === 'welcome')!['needGrants']).toBe(true);
    expect((await mcp(s, t.body['access_token']!)).status).toBe(401);
  });

  it('a phone that still holds its grants reconnects without a sync', async () => {
    const s = await setup();
    await connect(s);
    s.app.conn.terminate(1000, 'restart');
    const again = new FakeApp(s.gw, s.reg.installId, s.reg.key.pair);
    again.grantIds = [...s.app.grantIds];
    again.grants = [...s.app.grants];
    await again.connect();
    expect(again.received.find((f) => f['t'] === 'welcome')!['needGrants']).toBe(false);
  });
});

describe('Client ID Metadata Documents', () => {
  const docUrl = 'https://agent.example/oauth/client.json';
  const doc = {
    client_id: docUrl,
    client_name: 'Example Agent',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
  };

  it('pairs a CIMD client fetched from its URL and shows its name to the phone', async () => {
    let fetched = 0;
    const s = await setup({
      fetchClientMetadata: async (url: string) => {
        fetched++;
        return url === docUrl ? Response.json(doc) : new Response('no', { status: 404 });
      },
    });
    let client: Record<string, unknown> | undefined;
    s.app.onPair = (f) => {
      client = f['client'] as Record<string, unknown>;
      return { approved: true };
    };
    const { verifier, challenge } = await pkce();
    const a = await authorize(s.gw, {
      response_type: 'code',
      client_id: docUrl,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: s.resource,
    });
    expect(client).toMatchObject({ clientId: docUrl, name: 'Example Agent', registration: 'cimd' });
    const t = await token(s.gw, {
      grant_type: 'authorization_code',
      code: a.location!.searchParams.get('code')!,
      redirect_uri: REDIRECT,
      client_id: docUrl,
      code_verifier: verifier,
    });
    expect(t.status).toBe(200);
    await authorize(s.gw, {
      response_type: 'code',
      client_id: docUrl,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: s.resource,
    });
    expect(fetched).toBe(1); // cached
  });

  it('validates documents and refuses internal URLs', () => {
    expect(parseClientDocument(docUrl, doc)).toBeDefined();
    expect(
      parseClientDocument(docUrl, { ...doc, client_id: 'https://other.example/c.json' }),
    ).toBeUndefined();
    expect(
      parseClientDocument(docUrl, { ...doc, redirect_uris: ['http://evil.example/cb'] }),
    ).toBeUndefined();
    expect(
      parseClientDocument(docUrl, { ...doc, token_endpoint_auth_method: 'private_key_jwt' }),
    ).toBeUndefined();
    expect(isSafeDocumentUrl('https://agent.example/c.json')).toBe(true);
    for (const u of [
      'http://agent.example/c.json',
      'https://agent.example/',
      'https://127.0.0.1/c',
      'https://10.1.2.3/c',
      'https://localhost/c',
      'https://[::1]/c',
      'https://intranet/c',
      'https://agent.example:8443/c',
    ]) {
      expect(isSafeDocumentUrl(u), u).toBe(false);
    }
    expect(isInternalHost('169.254.169.254')).toBe(true);
    expect(isInternalHost('claude.ai')).toBe(false);
  });
});
