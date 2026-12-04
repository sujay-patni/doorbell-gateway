import { describe, expect, it } from 'vitest';
import { authClass, userAgentClass } from '../src/index.ts';
import { FakeApp, ISSUER, modern, register, testGateway } from './helpers.ts';

async function connected(extra = {}) {
  const t = testGateway(extra);
  const reg = await register(t.gw);
  const app = new FakeApp(t.gw, reg.installId, reg.key.pair);
  await app.connect();
  return { ...t, reg, app };
}

describe('request-shape classes', () => {
  it('classifies user agents into a fixed set', () => {
    expect(userAgentClass(undefined)).toBe('none');
    expect(userAgentClass('  ')).toBe('none');
    expect(userAgentClass('Claude-User (+https://support.anthropic.com/)')).toBe('claude-user');
    expect(userAgentClass('Claude/1.0')).toBe('claude');
    expect(userAgentClass('python-httpx/0.28.1')).toBe('httpx');
    expect(userAgentClass('curl/8.7.1')).toBe('curl');
    expect(userAgentClass('Mozilla/5.0 (Macintosh)')).toBe('browser');
    expect(userAgentClass('node')).toBe('other');
  });

  it('classifies Authorization headers without reading the value', () => {
    expect(authClass(undefined)).toBe('none');
    expect(authClass(null)).toBe('none');
    expect(authClass('Bearer abc')).toBe('bearer');
    expect(authClass('bearer abc')).toBe('bearer');
    expect(authClass('Basic Zm9vOmJhcg==')).toBe('other');
    expect(authClass('Bearer')).toBe('other');
  });
});

describe('MCP edge request logging', () => {
  it('logs every connector request on arrival with coarse classes only', async () => {
    const { gw, reg, logs } = await connected({ allowedOrigins: ['https://client.example'] });
    const token = 'invalid-token-value-1234567890';
    const ua = 'Claude-User (+https://support.anthropic.com/) build-xyz';
    const res = await modern(gw, reg.installId, token, 'initialize', {}, { 'user-agent': ua });
    expect(res.status).toBe(401);
    const start = logs.find((l) => l.e.event === 'mcp.start');
    expect(start?.e).toMatchObject({
      installId: reg.installId,
      method: 'POST',
      ua: 'claude-user',
      auth: 'bearer',
      origin: 'none',
    });
    expect(logs.find((l) => l.e.event === 'mcp.refused')?.e).toMatchObject({
      reason: 'invalid_token',
      ua: 'claude-user',
      auth: 'bearer',
      origin: 'none',
    });
    expect(logs.find((l) => l.e.event === 'http' && l.e.reason?.endsWith('/mcp'))?.e.ua).toBe('claude-user');

    logs.length = 0;
    const origins = [ISSUER, 'https://client.example', 'https://elsewhere.example'];
    for (const origin of origins) await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { origin });
    expect(logs.filter((l) => l.e.event === 'mcp.start').map((l) => l.e.origin)).toEqual([
      'own',
      'listed',
      'other',
    ]);

    // A GET (refused before authentication) still records its shape.
    logs.length = 0;
    await gw.app.request(`/i/${reg.installId}/mcp`, { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(logs.find((l) => l.e.event === 'mcp.refused')?.e).toMatchObject({
      reason: 'method',
      ua: 'browser',
      auth: 'none',
    });
  });

  it('never writes header values or tokens to the log', async () => {
    const { gw, reg, logs } = await connected();
    const token = `dat_${'q'.repeat(43)}`; // synthetic, built at runtime so secret scanners see no literal
    const ua = 'Claude-User UNIQUE-UA-MARKER';
    const origin = 'https://unique-origin-marker.example';
    await modern(gw, reg.installId, token, 'tools/list', {}, { 'user-agent': ua, origin });
    await modern(gw, reg.installId, reg.devToken, 'tools/list', {}, { 'user-agent': ua, origin });
    const text = JSON.stringify(logs);
    expect(logs.some((l) => l.e.event === 'mcp.start')).toBe(true);
    for (const secret of [token, reg.devToken, 'UNIQUE-UA-MARKER', 'unique-origin-marker']) {
      expect(text).not.toContain(secret);
    }
  });
});
