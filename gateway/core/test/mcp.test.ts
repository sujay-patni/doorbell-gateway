import { describe, expect, it } from 'vitest';
import { handleMcp } from '../src/index.ts';
import { echoCatalog, FakeApp, legacy, modern, MODERN_META, register, testGateway } from './helpers.ts';

async function connected(extra = {}) {
  const t = testGateway(extra);
  const reg = await register(t.gw);
  const app = new FakeApp(t.gw, reg.installId, reg.key.pair);
  await app.connect();
  return { ...t, reg, app };
}

describe('MCP edge: transport rules', () => {
  it('405 for GET, any Origin on a public gateway, 401 without a token, 404 for an unknown install', async () => {
    const { gw, reg, logs } = await connected();
    expect((await gw.app.request(`/i/${reg.installId}/mcp`)).status).toBe(405);
    expect(logs.some((l) => l.e.event === 'mcp.refused' && l.e.reason === 'method')).toBe(true);
    // Requests carry bearer tokens only (no ambient credentials); agent platforms may send their own Origin.
    expect(
      (await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { origin: 'https://claude.ai' }))
        .status,
    ).toBe(200);
    expect((await modern(gw, reg.installId, 'wrong-token-123', 'tools/list')).status).toBe(401);
    expect((await modern(gw, 'in_unknown_install_00', reg.devToken, 'tools/list')).status).toBe(404);
  });

  it('by default a public gateway accepts any Origin, but an Origin alone grants nothing', async () => {
    const { gw, reg } = await connected();
    const page = { origin: 'https://any-web-page.example' };
    expect((await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, page)).status).toBe(200);
    expect((await modern(gw, reg.installId, 'wrong-token-123', 'tools/list', {}, page)).status).toBe(401);
  });

  it("originPolicy 'allowlist' accepts only the gateway's own and the listed Origins", async () => {
    const { gw, reg, logs } = await connected({
      originPolicy: 'allowlist',
      allowedOrigins: ['https://client.example'],
    });
    const status = async (origin: string) =>
      (await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { origin })).status;
    expect(await status('https://claude.ai')).toBe(403);
    expect(logs.some((l) => l.e.event === 'mcp.refused' && l.e.reason === 'origin')).toBe(true);
    expect(await status('https://gw.test')).toBe(200);
    expect(await status('https://client.example')).toBe(200);
    expect((await modern(gw, reg.installId, reg.devToken, 'tools/list')).status).toBe(200); // no Origin
  });

  it("accepts the gateway's own Origin", async () => {
    const { gw, reg } = await connected();
    expect(
      (await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { origin: 'https://gw.test' })).status,
    ).toBe(200);
  });

  it('a loopback development gateway refuses foreign Host names (DNS rebinding)', async () => {
    // `originPolicy: 'any'` applies to public gateways only; loopback keeps the DNS-rebinding rule.
    const t = testGateway({ publicUrl: 'http://localhost:8787', originPolicy: 'any' });
    const reg = await register(t.gw);
    const res = (host: string) =>
      t.gw.app.request(`http://${host}/i/${reg.installId}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${reg.devToken}`, host, 'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    expect((await res('evil.example:8787')).status).toBe(403);
    const withOrigin = (origin: string) =>
      t.gw.app.request(`http://localhost:8787/i/${reg.installId}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${reg.devToken}`,
          host: 'localhost:8787',
          origin,
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    expect((await withOrigin('http://127.0.0.1:9999')).status).toBe(200);
    expect((await withOrigin('http://evil.example')).status).toBe(403);
    expect((await res('127.0.0.1:8787')).status).toBe(200);
  });

  it('a token works only for its own install', async () => {
    const { gw, reg } = await connected();
    const other = await register(gw);
    expect((await modern(gw, other.installId, reg.devToken, 'tools/list')).status).toBe(401);
  });

  it('rejects batches, parse errors and bad envelopes', async () => {
    const { gw, reg } = await connected();
    const post = (body: string) =>
      gw.app.request(`/i/${reg.installId}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${reg.devToken}` },
        body,
      });
    expect((await post('[]')).status).toBe(400);
    expect(((await (await post('{')).json()) as { error: { code: number } }).error.code).toBe(-32700);
    expect(
      ((await (await post('{"jsonrpc":"1.0","method":"x"}')).json()) as { error: { code: number } }).error
        .code,
    ).toBe(-32600);
  });

  it('modern: header mismatch is -32020, missing metadata is -32602, unknown version -32022', async () => {
    const { gw, reg } = await connected();
    let res = await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { 'mcp-method': 'tools/call' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32020);
    res = await modern(
      gw,
      reg.installId,
      reg.devToken,
      'tools/call',
      { name: 'add', arguments: { a: 1, b: 2 } },
      { 'mcp-name': 'echo_text' },
    );
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32020);
    res = await gw.app.request(`/i/${reg.installId}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${reg.devToken}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32602);
    res = await gw.app.request(`/i/${reg.installId}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${reg.devToken}`,
        'mcp-protocol-version': '2099-01-01',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
      }),
    });
    const body = (await res.json()) as { error: { code: number; data: { supported: string[] } } };
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain('2026-07-28');
  });

  it('accepts a base64-encoded Mcp-Name', async () => {
    const { gw, reg } = await connected();
    const encoded = `=?base64?${btoa('echo_text')}?=`;
    const res = await modern(
      gw,
      reg.installId,
      reg.devToken,
      'tools/call',
      { name: 'echo_text', arguments: { text: 'hi' } },
      { 'mcp-name': encoded },
    );
    expect(res.status).toBe(200);
  });

  it('notifications get 202 with no body; ping is legacy-only', async () => {
    const { gw, reg } = await connected();
    const n = await modern(gw, reg.installId, reg.devToken, 'notifications/cancelled', {}, {}, null);
    expect(n.status).toBe(202);
    expect(await n.text()).toBe('');
    expect((await modern(gw, reg.installId, reg.devToken, 'ping')).status).toBe(404);
    expect(
      ((await (await legacy(gw, reg.installId, reg.devToken, 'ping')).json()) as { result: object }).result,
    ).toEqual({});
  });
});

describe('MCP edge: discovery from the cache', () => {
  it('server/discover and tools/list are answered while the app is offline', async () => {
    const { gw, reg, app } = await connected();
    app.conn.terminate(1000, 'test');
    const d = (await (await modern(gw, reg.installId, reg.devToken, 'server/discover')).json()) as {
      result: Record<string, unknown>;
    };
    expect(d.result['resultType']).toBe('complete');
    expect(d.result['supportedVersions']).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
    expect(d.result['cacheScope']).toBe('private');
    const l = (await (await modern(gw, reg.installId, reg.devToken, 'tools/list')).json()) as {
      result: { tools: { name: string }[]; ttlMs: number; cacheScope: string };
    };
    expect(l.result.tools.map((t) => t.name)).toEqual(echoCatalog.tools.map((t) => t.name));
    expect(l.result.ttlMs).toBe(300_000);
    expect(l.result.cacheScope).toBe('private');
  });

  it('before the first connect, only doorbell_status is listed and explains setup', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    const l = (await (await modern(gw, reg.installId, reg.devToken, 'tools/list')).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(l.result.tools.map((t) => t.name)).toEqual(['doorbell_status']);
    const c = (await (
      await modern(gw, reg.installId, reg.devToken, 'tools/call', { name: 'doorbell_status' })
    ).json()) as {
      result: { content: { text: string }[] };
    };
    expect(c.result.content[0]!.text).toMatch(/Open the app/);
  });

  it('filters lists and calls by the grant scopes', async () => {
    const { gw, reg, storage } = await connected();
    const grant = { grantId: 'g1', clientId: 'c', scopes: ['echo:read'] };
    const call = (method: string, params: Record<string, unknown>) =>
      handleMcp(
        { hub: gw.hub, storage, logger: () => {}, wakeHoldMs: 10 },
        reg.installId,
        new Request('https://gw.test/x', {
          method: 'POST',
          headers: {
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...(params['name'] ? { 'mcp-name': String(params['name']) } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: MODERN_META } }),
        }),
        grant,
      );
    const l = (await (await call('tools/list', {})).json()) as { result: { tools: { name: string }[] } };
    expect(l.result.tools.map((t) => t.name)).not.toContain('set_greeting');
    const c = await call('tools/call', { name: 'set_greeting', arguments: { text: 'x' } });
    expect(c.status).toBe(400);
  });

  it('legacy initialize answers from the cache and never mints a session id', async () => {
    const { gw, reg } = await connected();
    const res = await gw.app.request(`/i/${reg.installId}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${reg.devToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      }),
    });
    expect(res.headers.get('mcp-session-id')).toBeNull();
    const body = (await res.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.serverInfo.name).toBe('dev.doorbell.echo');
  });

  it('2025-03-26 clients get no outputSchema or structuredContent', async () => {
    const { gw, reg } = await connected();
    const l = (await (
      await legacy(gw, reg.installId, reg.devToken, 'tools/list', {}, '2025-03-26')
    ).json()) as {
      result: { tools: Record<string, unknown>[] };
    };
    expect(l.result.tools[0]).not.toHaveProperty('outputSchema');
    const c = (await (
      await legacy(
        gw,
        reg.installId,
        reg.devToken,
        'tools/call',
        { name: 'add', arguments: { a: 1, b: 1 } },
        '2025-03-26',
      )
    ).json()) as {
      result: Record<string, unknown>;
    };
    expect(c.result).not.toHaveProperty('structuredContent');
    expect(c.result).not.toHaveProperty('resultType');
  });
});

describe('MCP edge: forwarding', () => {
  it('forwards tools/call with a normalised frame and wraps the result', async () => {
    const { gw, reg, app } = await connected();
    app.handler = (f) => ({
      outcome: 'result',
      result: { content: [{ type: 'text', text: 'ok' }], isError: false, seen: f['mcp'] },
    });
    const res = (await (
      await modern(gw, reg.installId, reg.devToken, 'tools/call', {
        name: 'add',
        arguments: { a: 1, b: 2 },
        _meta: { custom: 1 },
      })
    ).json()) as {
      result: { resultType: string; seen: Record<string, unknown>; _meta: Record<string, unknown> };
    };
    expect(res.result.resultType).toBe('complete');
    expect(res.result._meta['io.modelcontextprotocol/serverInfo']).toBeDefined();
    expect(res.result.seen).toEqual({
      protocolVersion: '2026-07-28',
      method: 'tools/call',
      name: 'add',
      params: { name: 'add', arguments: { a: 1, b: 2 } },
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
  });

  it('unknown tools never reach the app', async () => {
    const { gw, reg, app } = await connected();
    const res = await modern(gw, reg.installId, reg.devToken, 'tools/call', { name: 'nope' });
    expect(res.status).toBe(400);
    expect(app.received.some((f) => f['t'] === 'call')).toBe(false);
  });

  it('resources/read checks the catalog, then forwards; adds cache fields', async () => {
    const { gw, reg, app } = await connected();
    app.handler = () => ({ outcome: 'result', result: { contents: [{ uri: 'echo://item/a', text: '{}' }] } });
    const ok = (await (
      await modern(gw, reg.installId, reg.devToken, 'resources/read', { uri: 'echo://item/a' })
    ).json()) as {
      result: Record<string, unknown>;
    };
    expect(ok.result['ttlMs']).toBe(0);
    expect(
      (await modern(gw, reg.installId, reg.devToken, 'resources/read', { uri: 'file:///etc/passwd' })).status,
    ).toBe(400);
  });

  it('app errors become JSON-RPC errors; app offline becomes a tool error after the hold time', async () => {
    const { gw, reg, app } = await connected();
    app.handler = () => ({ outcome: 'error', error: { code: -32602, message: 'Unknown tool' } });
    const e = (await (
      await modern(gw, reg.installId, reg.devToken, 'tools/call', { name: 'add' })
    ).json()) as { error: { code: number } };
    expect(e.error.code).toBe(-32602);
    app.conn.terminate(1000, 'gone');
    const started = Date.now();
    const off = (await (
      await modern(gw, reg.installId, reg.devToken, 'tools/call', { name: 'add' })
    ).json()) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(off.result.isError).toBe(true);
    expect(off.result.content[0]!.text).toMatch(/not reachable/);
  });

  it('waits for the app to connect within the hold time', async () => {
    const t = testGateway({ wakeHoldMs: 2_000 });
    const reg = await register(t.gw);
    const app = new FakeApp(t.gw, reg.installId, reg.key.pair);
    await app.connect();
    app.conn.terminate(1000, 'sleep');
    const pending = modern(t.gw, reg.installId, reg.devToken, 'tools/call', {
      name: 'add',
      arguments: { a: 1, b: 1 },
    });
    setTimeout(() => void new FakeApp(t.gw, reg.installId, reg.key.pair).connect(), 100);
    const res = (await (await pending).json()) as { result: { isError: boolean } };
    expect(res.result.isError).toBe(false);
  });

  it('bounds offline wake even when the provider never returns', async () => {
    let signal: AbortSignal | undefined;
    const { gw, reg, app } = await connected({
      wakeHoldMs: 25,
      wake: (_id: string, current: AbortSignal) => {
        signal = current;
        return new Promise(() => {});
      },
    });
    app.conn.terminate(1000, 'sleep');
    const response = await modern(gw, reg.installId, reg.devToken, 'tools/call', {
      name: 'add',
      arguments: { a: 1, b: 2 },
    });
    expect(response.status).toBe(200);
    expect((await response.json()) as object).toMatchObject({ result: { isError: true } });
    expect(signal?.aborted).toBe(true);
  }, 1_000);

  it('skips wake for discovery and reconnects without waiting for the provider response', async () => {
    let trigger!: () => void;
    const started = new Promise<void>((resolve) => (trigger = resolve));
    const wakes: string[] = [];
    let wakeSignal: AbortSignal | undefined;
    const { gw, reg, app } = await connected({
      wakeHoldMs: 500,
      wake: (id: string, signal: AbortSignal) => {
        wakes.push(id);
        wakeSignal = signal;
        trigger();
        return new Promise(() => {});
      },
    });
    app.conn.terminate(1000, 'sleep');
    expect((await modern(gw, reg.installId, reg.devToken, 'tools/list')).status).toBe(200);
    expect((await modern(gw, reg.installId, 'invalid', 'tools/call', { name: 'add' })).status).toBe(401);
    expect(wakes).toEqual([]);

    const response = modern(gw, reg.installId, reg.devToken, 'tools/call', {
      name: 'add',
      arguments: { a: 1, b: 2 },
    });
    await started;
    const awake = new FakeApp(gw, reg.installId, reg.key.pair);
    await awake.connect();
    expect((await (await response).json()) as object).toMatchObject({ result: { isError: false } });
    expect(wakes).toEqual([reg.installId]);
    expect(wakeSignal?.aborted).toBe(true);
    awake.conn.terminate(1000, 'complete');
  });

  it('times out at the call deadline and cancels on the app', async () => {
    const { gw, reg, app } = await connected({ limits: { callTimeoutMs: 80 } });
    app.handler = () => ({ skip: true });
    const res = (await (
      await modern(gw, reg.installId, reg.devToken, 'tools/call', { name: 'slow', arguments: { ms: 1 } })
    ).json()) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0]!.text).toMatch(/in time/);
    await new Promise((r) => setTimeout(r, 10));
    expect(app.received.some((f) => f['t'] === 'cancel' && f['reason'] === 'deadline')).toBe(true);
  });

  it('cancels on the app when the agent disconnects', async () => {
    const { gw, reg, app } = await connected();
    app.handler = () => ({ skip: true });
    const abort = new AbortController();
    const req = new Request(`https://gw.test/i/${reg.installId}/mcp`, {
      method: 'POST',
      signal: abort.signal,
      headers: { authorization: `Bearer ${reg.devToken}`, 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add' } }),
    });
    const pending = gw.app.fetch(req);
    await new Promise((r) => setTimeout(r, 30));
    abort.abort();
    await pending;
    expect(app.received.some((f) => f['t'] === 'cancel' && f['reason'] === 'client_gone')).toBe(true);
  });

  it('rate limits per install', async () => {
    const { gw, reg } = await connected({ requestsPerMinute: 3 });
    const statuses = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await modern(gw, reg.installId, reg.devToken, 'tools/list')).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
  });
});
