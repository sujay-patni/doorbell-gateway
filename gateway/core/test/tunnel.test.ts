import { describe, expect, it } from 'vitest';
import { catalogHash, Close } from '../src/index.ts';
import { echoCatalog, FakeApp, modern, newKey, register, testGateway } from './helpers.ts';

describe('tunnel handshake', () => {
  it('accepts a valid signature, publishes the catalog once, skips it on reconnect', async () => {
    const { gw, reg, storage } = await (async () => {
      const t = testGateway();
      return { ...t, reg: await register(t.gw) };
    })();
    const first = new FakeApp(gw, reg.installId, reg.key.pair);
    await first.connect();
    expect(first.received.find((f) => f['t'] === 'welcome')!['needCatalog']).toBe(true);
    expect((await storage.getCatalog(reg.installId))!.hash).toBe(await catalogHash(echoCatalog));
    first.conn.terminate(1000, 'x');
    const second = new FakeApp(gw, reg.installId, reg.key.pair);
    await second.connect();
    expect(second.received.find((f) => f['t'] === 'welcome')!['needCatalog']).toBe(false);
  });

  it('closes 4401 on a bad signature, a different key or another gateway issuer', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    const bad = new FakeApp(gw, reg.installId, reg.key.pair, { badSignature: true });
    await expect(bad.connect()).rejects.toThrow();
    expect(bad.closed?.code).toBe(Close.auth);
    const other = await newKey();
    const wrongKey = new FakeApp(gw, reg.installId, other.pair);
    await expect(wrongKey.connect()).rejects.toThrow();
    expect(wrongKey.closed?.code).toBe(Close.auth);
    const replayed = new FakeApp(gw, reg.installId, reg.key.pair, { issuer: 'https://other.gw' });
    await expect(replayed.connect()).rejects.toThrow();
    expect(replayed.closed?.code).toBe(Close.auth);
    expect(gw.hub.isConnected(reg.installId)).toBe(false);
  });

  it('closes 4401 when the first frame is not hello', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    let closed = 0;
    const conn = gw.hub.open(reg.installId, { send: () => {}, close: (code) => (closed = code) });
    await conn.onMessage(
      JSON.stringify({ v: 1, t: 'result', rid: 'r_000000000', outcome: 'result', result: {} }),
    );
    expect(closed).toBe(Close.auth);
  });

  it('closes 4400 on invalid JSON and 4413 on oversized frames', async () => {
    const { gw } = testGateway({ limits: { maxFrameBytes: 100 } });
    const reg = await register(gw);
    let closed = 0;
    const a = gw.hub.open(reg.installId, { send: () => {}, close: (code) => (closed = code) });
    await a.onMessage('not json');
    expect(closed).toBe(Close.protocol);
    const b = gw.hub.open(reg.installId, { send: () => {}, close: (code) => (closed = code) });
    await b.onMessage('x'.repeat(101));
    expect(closed).toBe(Close.tooLarge);
  });

  it('a newer connection replaces the older one (4409) and fails its calls', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    const a = new FakeApp(gw, reg.installId, reg.key.pair);
    await a.connect();
    a.handler = () => ({ skip: true });
    const pending = modern(gw, reg.installId, reg.devToken, 'tools/call', {
      name: 'add',
      arguments: { a: 1, b: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));
    const b = new FakeApp(gw, reg.installId, reg.key.pair);
    await b.connect();
    expect(a.closed?.code).toBe(Close.replaced);
    const res = (await (await pending).json()) as { result: { isError: boolean } };
    expect(res.result.isError).toBe(true);
  });
});

describe('catalog publish', () => {
  it('rejects an invalid catalog with problems and keeps no cache', async () => {
    const { gw, storage } = testGateway();
    const reg = await register(gw);
    const bad = { ...structuredClone(echoCatalog), tools: [{ ...echoCatalog.tools[0]!, scope: 'nope:x' }] };
    const app = new FakeApp(gw, reg.installId, reg.key.pair, { catalog: bad });
    await expect(app.connect()).rejects.toThrow(/C2/);
    expect(await storage.getCatalog(reg.installId)).toBeUndefined();
  });

  it('rejects a hash that does not match the content', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    const app = new FakeApp(gw, reg.installId, reg.key.pair, { hash: `sha256:${'0'.repeat(64)}` });
    await expect(app.connect()).rejects.toThrow(/Hash mismatch/);
  });

  it('rejects a catalog for another app id', async () => {
    const { gw } = testGateway();
    const reg = await register(gw);
    const other = structuredClone(echoCatalog);
    other.app.id = 'com.other.app';
    const app = new FakeApp(gw, reg.installId, reg.key.pair, { catalog: other });
    await expect(app.connect()).rejects.toThrow(/App id/);
  });
});

describe('concurrency', () => {
  it('limits calls in flight per tunnel', async () => {
    const t = testGateway({ limits: { maxConcurrent: 2 } });
    const reg = await register(t.gw);
    const app = new FakeApp(t.gw, reg.installId, reg.key.pair);
    await app.connect();
    let inFlight = 0;
    let peak = 0;
    app.handler = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
      return { outcome: 'result', result: { content: [], isError: false } };
    };
    const calls = Array.from({ length: 6 }, () =>
      modern(t.gw, reg.installId, reg.devToken, 'tools/call', { name: 'add', arguments: { a: 1, b: 1 } }),
    );
    const statuses = (await Promise.all(calls)).map((r) => r.status);
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(peak).toBe(2);
  });
});
