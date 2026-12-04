/**
 * End-to-end: Node gateway (SQLite on disk) + the Dart echo_app as a real process + real MCP clients.
 * Needs `dart` on PATH (or DART=/path/to/dart). Run with `npm run test:e2e`.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LogEvent } from '@doorbell-mcp/gateway-core';
import { runLiveChecks } from '../../../../conformance/src/live.ts';
import { SqliteStorage, startNodeGateway, type NodeGateway } from '../src/index.ts';

const run = promisify(execFile);
const DART = process.env['DART'] ?? 'dart';
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const echoDir = join(repo, 'examples/echo_app');
const CANARY = 'CANARY-7f3c9e1d-SYNTHETIC';
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '1' },
};

let dir: string;
let dbPath: string;
let node: NodeGateway;
let storage: SqliteStorage;
let app: ChildProcess | undefined;
const logs: string[] = [];
let installId: string;
let token: string;
let url: string;

async function startGateway(port = 0) {
  storage = new SqliteStorage(dbPath);
  node = await startNodeGateway({
    port,
    publicUrl: `http://localhost:${port}`,
    storage,
    logger: (level: string, e: LogEvent) => logs.push(JSON.stringify({ level, ...e })),
    devTokens: true,
    wakeHoldMs: 10_000,
  });
  return node;
}

/** Starts the echo app and resolves once the gateway itself sees the app's tunnel as live. */
async function startApp(): Promise<void> {
  const child = spawn(DART, ['run', 'echo_app', 'serve', '--state', join(dir, 'echo.json')], {
    cwd: echoDir,
  });
  app = child;
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`echo_app did not connect:\n${out}`)), 60_000);
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      // Match the full line: "disconnected (...)" also contains "connected".
      if (out.includes('connected (catalog')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (app === child) app = undefined;
      reject(new Error(`echo_app exited ${code}:\n${out}`));
    });
  });
  // The app logs "connected" on its side of the handshake; wait until the gateway has it live too.
  for (let i = 0; !node.gateway.hub.isConnected(installId); i++) {
    if (i >= 100) throw new Error('gateway never saw the echo_app tunnel as connected');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function stopApp() {
  app?.kill('SIGKILL');
  app = undefined;
}

/**
 * Every harness request opens a fresh connection (`connection: close`). The test restarts the
 * gateway on the same port; a pooled keep-alive socket from before the restart can still look
 * usable to the client and fail with UND_ERR_SOCKET ("other side closed") or ECONNRESET. As a
 * second guard, a request that failed before any response arrived is retried once on a new socket.
 */
const RETRYABLE = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
const http: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  const send = () => fetch(input, { ...init, headers });
  try {
    return await send();
  } catch (e) {
    const code = (e as Error & { cause?: { code?: string } }).cause?.code;
    if (code && RETRYABLE.has(code) && !init.signal?.aborted) return send();
    throw e;
  }
};

async function mcp(method: string, params: Record<string, unknown> = {}, id = 1) {
  const name = method === 'resources/read' ? params['uri'] : params['name'];
  const res = await http(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' && { 'mcp-name': name }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'doorbell-e2e-'));
  dbPath = join(dir, 'gateway.db');
  // A fixed port so the issuer in the tunnel handshake matches the URL the app dials.
  const probe = await startGateway(0);
  const port = probe.port;
  await probe.close();
  storage.close();
  await startGateway(port);
  const { invite } = await node.gateway.createInvite();
  const { stdout } = await run(
    DART,
    [
      'run',
      'echo_app',
      'register',
      '--gateway',
      `http://localhost:${port}`,
      '--invite',
      invite,
      '--state',
      join(dir, 'echo.json'),
    ],
    { cwd: echoDir },
  );
  ({ installId } = JSON.parse(stdout.trim().split('\n').pop()!));
  token = JSON.parse(readFileSync(join(dir, 'echo.json'), 'utf8')).registration.devToken;
  url = `http://localhost:${port}/i/${installId}/mcp`;
  await startApp();
});

// A failed test must not leave later ones talking to an offline app.
beforeEach(async () => {
  if (!app || !node.gateway.hub.isConnected(installId)) {
    stopApp();
    await startApp();
  }
});

afterAll(async () => {
  stopApp();
  await node?.close();
  storage?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('gateway + Dart app', () => {
  it('discovers and calls tools in the 2026-07-28 era', async () => {
    const d = await mcp('server/discover');
    expect(d.body['result'].capabilities.tools).toEqual({ listChanged: false });
    const list = await mcp('tools/list');
    expect(list.body['result'].tools.map((t: { name: string }) => t.name)).toContain('list_items');
    const add = await mcp('tools/call', { name: 'add', arguments: { a: 40, b: 2 } });
    expect(add.body['result'].structuredContent).toEqual({ sum: 42 });
    const page = await mcp('tools/call', { name: 'list_items', arguments: { limit: 50, offset: 100 } });
    expect(page.body['result'].structuredContent.items).toHaveLength(20);
    expect(page.body['result'].structuredContent.nextOffset).toBeNull();
  });

  it('enforces argument schemas on the device and hides internal errors', async () => {
    const bad = await mcp('tools/call', { name: 'list_items', arguments: { limit: 500 } });
    expect(bad.body['result'].isError).toBe(true);
    const crash = await mcp('tools/call', { name: 'crash', arguments: {} });
    expect(crash.body['result'].isError).toBe(true);
    expect(JSON.stringify(crash.body)).not.toContain('internal detail');
  });

  it('works with the MCP Inspector CLI (legacy initialize handshake)', async () => {
    const inspector = (args: string[]) =>
      run(
        'npx',
        [
          '@modelcontextprotocol/inspector',
          '--cli',
          url,
          '--transport',
          'http',
          '--header',
          `Authorization: Bearer ${token}`,
          ...args,
        ],
        {
          cwd: repo,
          timeout: 60_000,
        },
      );
    const list = JSON.parse((await inspector(['--method', 'tools/list'])).stdout);
    expect(list.tools.map((t: { name: string }) => t.name)).toEqual([
      'echo_text',
      'add',
      'list_items',
      'slow',
      'refuse',
      'crash',
      'set_greeting',
    ]);
    const call = JSON.parse(
      (await inspector(['--method', 'tools/call', '--tool-name', 'add', '--tool-arg', 'a=2', 'b=3'])).stdout,
    );
    expect(call.structuredContent).toEqual({ sum: 5 });
    const read = JSON.parse(
      (await inspector(['--method', 'resources/read', '--uri', 'echo://item/item-3'])).stdout,
    );
    expect(JSON.parse(read.contents[0].text)).toEqual({ id: 'item-3', label: 'Item 3' });
  });

  it('serves discovery from the SQLite cache with the app offline and after a gateway restart', async () => {
    stopApp();
    const port = node.port;
    await node.close();
    storage.close();
    await startGateway(port);
    const list = await mcp('tools/list');
    expect(list.body['result'].tools).toHaveLength(7);
    const off = await http(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'add', arguments: { a: 1, b: 1 } },
      }),
      signal: AbortSignal.timeout(500),
    }).catch((e: Error) => e);
    expect(off).toBeInstanceOf(Error); // held while waiting for the app (wakeHoldMs 10 s)
    await startApp();
    const back = await mcp('tools/call', { name: 'add', arguments: { a: 1, b: 1 } });
    expect(back.body['result'].structuredContent).toEqual({ sum: 2 });
  });

  it('passes doorbell-conformance run (H2, H3, H4, H6) against the live app', async () => {
    const checks = await runLiveChecks({ url, token, fetch: http });
    expect(checks.filter((c) => c.status === 'fail')).toEqual([]);
    const ids = new Set(checks.map((c) => c.id));
    for (const id of [
      'discover',
      'tools-list',
      'H2-unknown-argument',
      'H6-page-bound',
      'H4-structured',
      'H3-refusal',
    ]) {
      expect(ids.has(id), id).toBe(true);
    }
    // The write tool is never called.
    expect(checks.find((c) => c.tool === 'set_greeting')?.status).toBe('warn');
  });

  it('never stores or logs request or response bodies (canary)', async () => {
    const echoed = await mcp('tools/call', { name: 'echo_text', arguments: { text: CANARY } });
    expect(echoed.body['result'].structuredContent.text).toBe(CANARY); // the canary did travel both ways
    await mcp('resources/read', { uri: `echo://item/${CANARY}` });
    await mcp('tools/call', { name: 'refuse', arguments: { reason: CANARY } });
    await mcp('tools/call', { name: 'set_greeting', arguments: { text: CANARY } });
    await mcp('resources/read', { uri: 'echo://greeting' });

    expect(logs.length).toBeGreaterThan(10);
    expect(logs.join('\n')).not.toContain(CANARY);
    for (const file of readdirSync(dir).filter((f) => f.startsWith('gateway.db'))) {
      expect(readFileSync(join(dir, file)).includes(Buffer.from(CANARY)), file).toBe(false);
    }
  });
});
