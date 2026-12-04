/**
 * End-to-end OAuth: Node gateway (SQLite, no development tokens) + the Dart echo_app approving pairings
 * interactively, driven by a scripted OAuth client following the MCP authorization flow.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { b64urlEncode, type LogEvent, utf8 } from '@doorbell-mcp/gateway-core';
import { SqliteStorage, startNodeGateway, type NodeGateway } from '../src/index.ts';

const run = promisify(execFile);
const DART = process.env['DART'] ?? 'dart';
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const echoDir = join(repo, 'examples/echo_app');
const cloudflare = process.env['DOORBELL_E2E_TARGET'] === 'cloudflare';
const testAdmin = 'cloudflare-e2e-admin-only';
const testRegistryKey = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const REDIRECT = 'http://127.0.0.1:53682/callback'; // a native client's loopback redirect

let dir: string;
let node: NodeGateway;
let worker: ChildProcess | undefined;
let storage: SqliteStorage;
let app: ChildProcess;
let appOut = '';
let base: string;
let installId: string;
const logs: string[] = [];
const secrets: string[] = [];
/** Pairing IDs: polling one returns the authorization code, so they must never be logged. */
const pairIds: string[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function startWorker(port: number) {
  const child = spawn(
    process.execPath,
    [
      join(repo, 'node_modules/wrangler/bin/wrangler.js'),
      'dev',
      '--local',
      '--log-level',
      'warn',
      '--config',
      'gateway/adapters/cloudflare/wrangler.jsonc',
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--var',
      `PUBLIC_URL:${base}`,
      '--var',
      'REGISTRATION:invite',
      '--var',
      `ADMIN_SECRET:${testAdmin}`,
      '--var',
      `PAIRING_STORAGE_KEY:${testRegistryKey}`,
      '--persist-to',
      join(dir, 'worker-storage'),
    ],
    {
      cwd: repo,
      env: {
        ...process.env,
        WRANGLER_LOG_PATH: join(dir, 'wrangler.log'),
        WRANGLER_SEND_METRICS: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  worker = child;
  child.stdout!.on('data', (d: Buffer) => logs.push(d.toString()));
  child.stderr!.on('data', (d: Buffer) => logs.push(d.toString()));
  const stopAt = Date.now() + 15_000;
  while (Date.now() <= stopAt && child.exitCode === null && child.signalCode === null) {
    const health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1_000) }).catch(
      () => undefined,
    );
    if (health?.ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Cloudflare Worker did not start:
${logs.join('')}`);
}

async function stopWorker() {
  const child = worker;
  worker = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

function storeFiles(): string[] {
  const root = cloudflare ? join(dir, 'worker-storage') : dir;
  return readdirSync(root, { recursive: cloudflare, withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?:gateway\.db|\.sqlite)(?:-wal|-shm)?$/.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString('latin1'));
}

function startApp() {
  appOut = '';
  app = spawn(DART, ['run', 'echo_app', 'serve', '--state', join(dir, 'echo.json'), '--approve', 'ask'], {
    cwd: echoDir,
  });
  app.stdout!.on('data', (d: Buffer) => (appOut += d.toString()));
  return waitForOutput('connected');
}

async function waitForOutput(text: string, from = 0) {
  for (let i = 0; i < 600; i++) {
    if (appOut.indexOf(text, from) >= 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`echo_app never printed "${text}"; output: ${appOut}`);
}

async function command(line: string, expect: string) {
  const from = appOut.length;
  app.stdin!.write(`${line}\n`);
  await waitForOutput(expect, from);
}

async function pkce() {
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))));
  return { verifier, challenge };
}

async function form(path: string, body: Record<string, string>) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

/** What an MCP client does: discover, register, authorize in a browser, exchange the code. */
async function connectAgent({ checkConcurrentRequest = false } = {}) {
  const resource = `${base}/i/${installId}/mcp`;
  const challenge401 = await fetch(resource, { method: 'POST', body: '{}' });
  const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge401.headers.get('www-authenticate')!)![1]!;
  const prm = (await (await fetch(prmUrl)).json()) as {
    authorization_servers: string[];
    scopes_supported: string[];
  };
  const as = (await (
    await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, string>;
  const reg = (await (
    await fetch(as['registration_endpoint']!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'E2E Agent',
        redirect_uris: [REDIRECT],
        application_type: 'native',
      }),
    })
  ).json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const authorize = new URL(as['authorization_endpoint']!);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    scope: prm.scopes_supported.join(' '),
    resource,
  })) {
    authorize.searchParams.set(k, v);
  }
  // The "browser": follow redirects manually until we land on the client's redirect URI.
  const from = appOut.length;
  const res = await fetch(authorize, { redirect: 'manual' });
  expect(res.status).toBe(303);
  const pairUrl = res.headers.get('location')!;
  pairIds.push(new URL(pairUrl).pathname.split('/').pop()!);
  await waitForOutput('Approve? [y/N]', from);
  const codeShownOnDevice = / code ([A-Z]+-\d{2}) /.exec(appOut.slice(from))![1]!;
  const page = await fetch(pairUrl, { redirect: 'manual' });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(codeShownOnDevice);
  secrets.push(codeShownOnDevice);
  if (checkConcurrentRequest) {
    const concurrent = await fetch(authorize, { redirect: 'manual' });
    expect(concurrent.status).toBe(303);
    const denied = await waitForRedirect(concurrent.headers.get('location')!);
    expect(denied.searchParams.get('error')).toBe('access_denied');
  }
  app.stdin!.write('y\n');

  const back = await waitForRedirect(pairUrl);
  expect(back.searchParams.get('iss')).toBe(base);
  expect(back.searchParams.get('state')).toBe('st-1');
  const code = back.searchParams.get('code')!;
  const tokens = await form('/oauth/token', {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT,
    client_id: reg.client_id,
    code_verifier: verifier,
    resource,
  });
  expect(tokens.status).toBe(200);
  secrets.push(code, tokens.body['access_token']!, tokens.body['refresh_token']!);
  return { clientId: reg.client_id, tokens: tokens.body, resource };
}

async function waitForRedirect(pairUrl: string) {
  for (let i = 0; i < 300; i++) {
    const res = await fetch(pairUrl, { redirect: 'manual' });
    if (res.status === 302) {
      const location = res.headers.get('location')!;
      expect(location.startsWith(REDIRECT)).toBe(true);
      return new URL(location);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('OAuth pairing did not reach the client redirect');
}

async function call(token: string, name = 'add', args: Record<string, unknown> = { a: 20, b: 22 }) {
  const res = await fetch(`${base}/i/${installId}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  return {
    status: res.status,
    body: res.status === 200 ? ((await res.json()) as Record<string, any>) : undefined,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'doorbell-oauth-e2e-'));
  const port = await freePort();
  base = `http://${cloudflare ? '127.0.0.1' : 'localhost'}:${port}`;
  let invite: string;
  if (cloudflare) {
    await startWorker(port);
    const res = await fetch(`${base}/v1/admin/invites`, {
      method: 'POST',
      headers: { authorization: `Bearer ${testAdmin}` },
    });
    expect(res.status).toBe(201);
    ({ invite } = (await res.json()) as { invite: string });
  } else {
    storage = new SqliteStorage(join(dir, 'gateway.db'));
    node = await startNodeGateway({
      port,
      publicUrl: base,
      storage,
      logger: (level: string, e: LogEvent) => logs.push(JSON.stringify({ level, ...e })),
      devTokens: false,
      wakeHoldMs: 5_000,
    });
    ({ invite } = await node.gateway.createInvite());
  }
  const { stdout } = await run(
    DART,
    ['run', 'echo_app', 'register', '--gateway', base, '--invite', invite, '--state', join(dir, 'echo.json')],
    {
      cwd: echoDir,
    },
  );
  installId = JSON.parse(stdout.trim().split('\n').pop()!).installId;
  await startApp();
});

afterAll(async () => {
  app?.kill('SIGKILL');
  await node?.close();
  await stopWorker();
  storage?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('OAuth with on-device pairing (gateway + Dart app)', () => {
  let agent: Awaited<ReturnType<typeof connectAgent>>;

  it('an MCP client connects through discovery, registration, pairing and PKCE, then calls a tool', async () => {
    agent = await connectAgent({ checkConcurrentRequest: true });
    expect(appOut).toMatch(/pair request: E2E Agent \(dcr\) code [A-Z]+-\d{2} scopes echo:read echo:write/);
    const r = await call(agent.tokens['access_token']!);
    expect(r.body!['result'].structuredContent).toEqual({ sum: 42 });
  });

  it('refresh rotates tokens and the new access token works', async () => {
    const r = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: agent.tokens['refresh_token']!,
      client_id: agent.clientId,
      resource: agent.resource,
    });
    expect(r.status).toBe(200);
    secrets.push(r.body['access_token']!, r.body['refresh_token']!);
    agent.tokens = r.body;
    expect((await call(agent.tokens['access_token']!)).status).toBe(200);
  });

  it('the approval closed the pairing window: a second connection needs the user to reopen it', async () => {
    const resource = `${base}/i/${installId}/mcp`;
    const res = await fetch(
      `${base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: agent.clientId, redirect_uri: REDIRECT, code_challenge: (await pkce()).challenge, code_challenge_method: 'S256', resource })}`,
      { redirect: 'manual' },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Accept new connection');
  });

  it('revoking on the phone stops access at once, and stays revoked after the app restarts', async () => {
    await command('revoke-all', 'revoked all');
    await new Promise((r) => setTimeout(r, 200));
    expect((await call(agent.tokens['access_token']!)).status).toBe(401);
    app.kill('SIGKILL');
    await startApp();
    expect((await call(agent.tokens['access_token']!)).status).toBe(401);
    const refresh = await form('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: agent.tokens['refresh_token']!,
      client_id: agent.clientId,
    });
    expect(refresh.body['error']).toBe('invalid_grant');
  });

  it('a new pairing works after the user reopens the window', async () => {
    await command('accept', 'accepting');
    await new Promise((r) => setTimeout(r, 200));
    const again = await connectAgent();
    expect((await call(again.tokens['access_token']!)).status).toBe(200);
  });

  it('restores the pairing window after a dropped tunnel without restarting the app', async () => {
    await command('accept', 'accepting');
    const from = appOut.length;
    if (cloudflare) {
      await stopWorker();
      await startWorker(Number(new URL(base).port));
    } else {
      expect(node.gateway.hub.send(installId, { v: 1, t: 'bye', reason: 'update' })).toBe(true);
    }
    await waitForOutput('disconnected (', from);
    await waitForOutput('connected (catalog', from);
    if (!cloudflare) expect(node.gateway.hub.acceptUntil(installId)).toBeGreaterThan(Date.now());

    const again = await connectAgent();
    expect((await call(again.tokens['access_token']!)).status).toBe(200);
  });

  it('stores and logs no token, code or call content in plain text', async () => {
    const canary = 'CANARY-oauth-5e1f';
    const fresh = await connectAgentAfterAccept();
    const echoed = await call(fresh.tokens['access_token']!, 'echo_text', { text: canary });
    expect(echoed.body!['result'].structuredContent.text).toBe(canary);
    const databaseRecords = storeFiles();
    expect(databaseRecords.length).toBeGreaterThan(0);
    const haystack = [logs.join('\n'), ...databaseRecords].join('\n');
    expect(secrets.length).toBeGreaterThanOrEqual(8);
    for (const s of [...secrets, canary]) expect(haystack.includes(s), s.slice(0, 12)).toBe(false);
    expect(pairIds.length).toBeGreaterThanOrEqual(4);
    // Wrangler's development access logger is disabled by --log-level warn.
    if (!cloudflare) expect(logs.some((l) => l.includes('/oauth/pair/:pairId'))).toBe(true);
    for (const id of pairIds) expect(logs.join('\n').includes(id), id.slice(0, 8)).toBe(false);
  });
});

async function connectAgentAfterAccept() {
  await command('accept', 'accepting');
  await new Promise((r) => setTimeout(r, 200));
  return connectAgent();
}
