import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { clientIpFrom, SqliteStorage } from '../src/index.ts';

const dirs: string[] = [];
function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'doorbell-sqlite-'));
  dirs.push(dir);
  return join(dir, 'gateway.db');
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const jwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };

describe('wake quota', () => {
  it('deduplicates concurrent requests, persists after reopen and caps each rolling hour', async () => {
    const path = tempDb();
    const now = 4_000_000;
    const id = 'in_example';
    const initial = new SqliteStorage(path);
    await initial.createInstall({ id, appId: 'a.b', alg: 'ES256', publicKeyJwk: jwk, createdAt: now });
    const reserved = await Promise.all([initial.reserveWake(id, now), initial.reserveWake(id, now)]);
    expect(reserved).toEqual([true, false]);
    initial.close();
    const reopened = new SqliteStorage(path);
    expect(await reopened.reserveWake(id, now + 14_999)).toBe(false);
    for (let i = 1; i < 30; i++) {
      expect(await reopened.reserveWake(id, now + i * 15_000)).toBe(true);
    }
    expect(await reopened.reserveWake(id, now + 30 * 15_000)).toBe(false);
    expect(await reopened.reserveWake(id, now + 3_599_999)).toBe(false);
    expect(await reopened.reserveWake(id, now + 3_600_000)).toBe(true);
    await reopened.deleteInstall(id);
    expect(await reopened.reserveWake(id, now + 3_615_000)).toBe(false);
    reopened.close();
  });
});

describe('SqliteStorage idle installs', () => {
  it('lists idle installs by last handshake and deletes an install with everything it owns', async () => {
    const s = new SqliteStorage(tempDb());
    await s.createInstall({ id: 'in_old', appId: 'a.b', alg: 'ES256', publicKeyJwk: jwk, createdAt: 100 });
    await s.createInstall({
      id: 'in_new',
      appId: 'a.b',
      alg: 'ES256',
      publicKeyJwk: jwk,
      createdAt: 100,
      lastSeenAt: 100,
    });
    await s.touchInstall('in_new', 5_000);
    expect((await s.getInstall('in_new'))?.lastSeenAt).toBe(5_000);
    expect(await s.listIdleInstalls(1_000, 10)).toEqual(['in_old']);

    await s.putDevToken('dev-hash', 'in_old', 100);
    await s.putCatalog('in_old', { hash: 'h', catalog: {} as never, updatedAt: 100 });
    await s.putGrant({
      grantId: 'g_1',
      installId: 'in_old',
      clientId: 'c',
      clientName: 'C',
      scopes: [],
      jws: 'j',
      createdAt: 100,
    });
    await s.putCode('code-hash', {
      grantId: 'g_1',
      installId: 'in_old',
      clientId: 'c',
      redirectUri: 'https://c.example/cb',
      codeChallenge: 'x',
      resource: 'r',
      expiresAt: 200,
    });
    await s.putToken('tok-hash', {
      kind: 'refresh',
      grantId: 'g_1',
      installId: 'in_old',
      clientId: 'c',
      resource: 'r',
      expiresAt: 200,
    });

    await s.deleteInstall('in_old');
    expect(await s.getInstall('in_old')).toBeUndefined();
    expect(await s.getDevTokenInstall('dev-hash')).toBeUndefined();
    expect(await s.getCatalog('in_old')).toBeUndefined();
    expect(await s.getGrant('g_1')).toBeUndefined();
    expect(await s.consumeCode('code-hash', 1)).toBeUndefined();
    expect(await s.getToken('tok-hash')).toBeUndefined();
    expect(await s.getInstall('in_new')).toBeDefined();
    s.close();
  });

  it('adds the last-seen column to a database created before it existed', async () => {
    const path = tempDb();
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE installs (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, alg TEXT NOT NULL, public_jwk TEXT NOT NULL,
      created_at INTEGER NOT NULL);
      INSERT INTO installs VALUES ('in_legacy', 'a.b', 'ES256', '${JSON.stringify(jwk)}', 100);`);
    old.close();
    const s = new SqliteStorage(path);
    expect((await s.getInstall('in_legacy'))?.lastSeenAt).toBeUndefined();
    expect(await s.listIdleInstalls(101, 10)).toEqual(['in_legacy']);
    await s.touchInstall('in_legacy', 500);
    expect(await s.listIdleInstalls(101, 10)).toEqual([]);
    s.close();
  });
});

describe('clientIpFrom', () => {
  async function ipOf(source: Parameters<typeof clientIpFrom>[0], headers: Record<string, string>) {
    const app = new Hono();
    const pick = clientIpFrom(source);
    app.get('/', (c) => c.text(pick(c) ?? 'none'));
    const env = { incoming: { socket: { remoteAddress: '192.0.2.10' } } };
    return (await app.request('/', { headers }, env)).text();
  }

  it('uses the socket address by default and ignores forwarding headers', async () => {
    expect(
      await ipOf('socket', { 'x-forwarded-for': '203.0.113.1', 'cf-connecting-ip': '203.0.113.2' }),
    ).toBe('192.0.2.10');
  });

  it("reads Cloudflare's header only when configured", async () => {
    expect(await ipOf('cf-connecting-ip', { 'cf-connecting-ip': '203.0.113.2' })).toBe('203.0.113.2');
    expect(await ipOf('cf-connecting-ip', {})).toBe('none');
  });

  it('takes the entry the trusted proxy appended last in X-Forwarded-For', async () => {
    expect(await ipOf('x-forwarded-for', { 'x-forwarded-for': '6.6.6.6, 203.0.113.3' })).toBe('203.0.113.3');
  });
});
