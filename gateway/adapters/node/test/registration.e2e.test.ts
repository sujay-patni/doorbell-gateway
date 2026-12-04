/**
 * End-to-end open self-registration: Node gateway in `open` mode + the Dart echo_app registering without
 * an invite (challenge signed by its own key), then registering again after the gateway forgets it.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryStorage } from '@doorbell-mcp/gateway-core';
import { startNodeGateway, type NodeGateway } from '../src/index.ts';

const run = promisify(execFile);
const DART = process.env['DART'] ?? 'dart';
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const echoDir = join(repo, 'examples/echo_app');

let dir: string;
let node: NodeGateway;
const storage = new MemoryStorage();
let base: string;
let app: ChildProcess | undefined;
let appOut = '';

const statePath = () => join(dir, 'echo.json');
const state = () =>
  JSON.parse(readFileSync(statePath(), 'utf8')) as { registration: { installId: string; devToken: string } };

async function waitForOutput(text: string, from = 0, ms = 60_000) {
  const until = Date.now() + ms;
  while (!appOut.slice(from).includes(text)) {
    if (Date.now() > until) throw new Error(`echo_app never printed "${text}":\n${appOut}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function call(installId: string, token: string) {
  const res = await fetch(`${base}/i/${installId}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      connection: 'close',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 2, b: 3 } },
    }),
  });
  return {
    status: res.status,
    body: res.status === 200 ? ((await res.json()) as Record<string, any>) : null,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'doorbell-reg-e2e-'));
  const options = { storage, devTokens: true, registration: 'open' as const, wakeHoldMs: 5_000 };
  const probe = await startNodeGateway({ ...options, port: 0, publicUrl: 'http://localhost:0' });
  const port = probe.port;
  await probe.close();
  base = `http://localhost:${port}`;
  node = await startNodeGateway({ ...options, port, publicUrl: base });
});

afterAll(async () => {
  app?.kill('SIGKILL');
  await node?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('open self-registration (gateway + Dart app)', () => {
  it('an app registers itself without an invite, proving its key, and serves calls', async () => {
    const { stdout } = await run(
      DART,
      ['run', 'echo_app', 'register', '--gateway', base, '--state', statePath()],
      { cwd: echoDir },
    );
    const { installId, connectorUrl } = JSON.parse(stdout.trim().split('\n').pop()!) as {
      installId: string;
      connectorUrl: string;
    };
    expect(connectorUrl).toBe(`${base}/i/${installId}/mcp`);
    expect(await storage.getInstall(installId)).toBeDefined();

    app = spawn(DART, ['run', 'echo_app', 'serve', '--state', statePath(), '--approve', 'none'], {
      cwd: echoDir,
    });
    app.stdout!.on('data', (d: Buffer) => (appOut += d.toString()));
    await waitForOutput('connected (catalog');
    const r = await call(installId, state().registration.devToken);
    expect(r.body!['result'].structuredContent).toEqual({ sum: 5 });
  });

  it('after the gateway forgets the install, the app registers again and keeps serving', async () => {
    const old = state().registration;
    const from = appOut.length;
    // What idle expiry does, then a dropped tunnel: the app's next handshake gets close 4404.
    await storage.deleteInstall(old.installId);
    expect(node.gateway.hub.send(old.installId, { v: 1, t: 'bye', reason: 'update' })).toBe(true);

    await waitForOutput(`install unknown to the gateway (${old.installId})`, from);
    await waitForOutput('registered again: ', from);
    await waitForOutput('connected (catalog', from);
    const next = state().registration;
    expect(next.installId).not.toBe(old.installId);
    expect(appOut.slice(from)).toContain(`${base}/i/${next.installId}/mcp`);

    expect((await call(next.installId, next.devToken)).body!['result'].structuredContent).toEqual({ sum: 5 });
    expect((await call(old.installId, old.devToken)).status).toBe(404);
  });
});
