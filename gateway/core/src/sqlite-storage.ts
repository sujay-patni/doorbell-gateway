import type {
  ClientRecord,
  CodeRecord,
  GrantRecord,
  InstallRecord,
  PushUpdate,
  PushUpdateResult,
  Storage,
  StoredCatalog,
  TokenRecord,
} from './storage.ts';
import { PUSH_UPDATE_WINDOW_MS, PUSH_UPDATES_PER_HOUR } from './storage.ts';
import type { PushTarget } from './wake/targets.ts';

type SqlValue = string | number | null;

export interface SqliteDriver {
  exec(query: string): void;
  prepare(query: string): {
    run(...params: SqlValue[]): { changes: number | bigint };
    get(...params: SqlValue[]): object | undefined;
    all(...params: SqlValue[]): object[];
  };
  transaction(callback: () => void): void;
}

/** Shared SQLite schema and storage operations for gateway adapters. */
export class SqliteGatewayStorage implements Storage {
  private readonly db: SqliteDriver;

  constructor(db: SqliteDriver) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS invites (
        code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        used_by TEXT, used_at INTEGER);
      CREATE TABLE IF NOT EXISTS installs (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, alg TEXT NOT NULL, public_jwk TEXT NOT NULL,
        created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dev_tokens (
        token_hash TEXT PRIMARY KEY, install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS catalogs (
        install_id TEXT PRIMARY KEY REFERENCES installs(id) ON DELETE CASCADE, hash TEXT NOT NULL,
        catalog TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY, install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        record TEXT NOT NULL, revoked_at INTEGER);
      CREATE INDEX IF NOT EXISTS grants_install ON grants(install_id);
      CREATE TABLE IF NOT EXISTS codes (
        code_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, record TEXT NOT NULL, used_at INTEGER);
      CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, kind TEXT NOT NULL, record TEXT NOT NULL,
        used_at INTEGER);
      CREATE INDEX IF NOT EXISTS tokens_grant ON tokens(grant_id);
      CREATE TABLE IF NOT EXISTS wake_attempts (
        install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        attempted_at INTEGER NOT NULL,
        PRIMARY KEY (install_id, attempted_at)
      );
      CREATE TABLE IF NOT EXISTS push_targets (
        install_id TEXT PRIMARY KEY REFERENCES installs(id) ON DELETE CASCADE,
        target TEXT,
        issued_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_updates (
        install_id TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        jti TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (install_id, jti)
      );
    `);
    // Added for idle-install expiry; older databases get the column on open.
    const columns = this.db.prepare('PRAGMA table_info(installs)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'last_seen_at')) {
      this.db.exec('ALTER TABLE installs ADD COLUMN last_seen_at INTEGER');
    }
  }

  /** A rolling 30-attempt hourly budget, with one send per install per 15-second wake window. */
  async reserveWake(installId: string, now: number): Promise<boolean> {
    const reserved = this.db
      .prepare(
        `INSERT INTO wake_attempts (install_id, attempted_at)
       SELECT id, ? FROM installs WHERE id = ?
       AND (SELECT COUNT(*) FROM wake_attempts WHERE install_id = ? AND attempted_at > ?) < 30
       AND NOT EXISTS (SELECT 1 FROM wake_attempts WHERE install_id = ? AND attempted_at > ?)`,
      )
      .run(now, installId, installId, now - 3_600_000, installId, now - 15_000);
    if (reserved.changes === 0 || reserved.changes === 0n) return false;
    this.db
      .prepare('DELETE FROM wake_attempts WHERE install_id = ? AND attempted_at <= ?')
      .run(installId, now - 3_600_000);
    return true;
  }

  async createInvite(codeHash: string, createdAt: number, expiresAt: number): Promise<void> {
    this.db
      .prepare('INSERT INTO invites (code_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(codeHash, createdAt, expiresAt);
  }

  async consumeInvite(codeHash: string, installId: string, now: number): Promise<boolean> {
    const r = this.db
      .prepare(
        'UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ? AND used_by IS NULL AND expires_at >= ?',
      )
      .run(installId, now, codeHash, now);
    return r.changes === 1;
  }

  async createInstall(r: InstallRecord): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO installs (id, app_id, alg, public_jwk, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(r.id, r.appId, r.alg, JSON.stringify(r.publicKeyJwk), r.createdAt, r.lastSeenAt ?? null);
  }

  async touchInstall(id: string, at: number): Promise<void> {
    this.db.prepare('UPDATE installs SET last_seen_at = ? WHERE id = ?').run(at, id);
  }

  async listIdleInstalls(before: number, limit: number): Promise<string[]> {
    const rows = this.db
      .prepare(
        'SELECT id FROM installs WHERE COALESCE(last_seen_at, created_at) < ? ' +
          'ORDER BY COALESCE(last_seen_at, created_at) LIMIT ?',
      )
      .all(before, limit) as { id: string }[];
    return rows.map((r) => String(r.id));
  }

  async deleteInstall(id: string): Promise<void> {
    this.db.transaction(() => {
      const inGrants = 'grant_id IN (SELECT grant_id FROM grants WHERE install_id = ?)';
      this.db.prepare(`DELETE FROM codes WHERE ${inGrants}`).run(id);
      this.db.prepare(`DELETE FROM tokens WHERE ${inGrants}`).run(id);
      // Catalog, development tokens and grants cascade from the install row.
      this.db.prepare('DELETE FROM installs WHERE id = ?').run(id);
    });
  }

  async getInstall(id: string): Promise<InstallRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM installs WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row['id']),
      appId: String(row['app_id']),
      alg: row['alg'] as InstallRecord['alg'],
      publicKeyJwk: JSON.parse(String(row['public_jwk'])) as JsonWebKey,
      createdAt: Number(row['created_at']),
      ...(row['last_seen_at'] != null && { lastSeenAt: Number(row['last_seen_at']) }),
    };
  }

  async getPushTarget(installId: string): Promise<PushTarget | null | undefined> {
    const row = this.db.prepare('SELECT target FROM push_targets WHERE install_id = ?').get(installId) as
      { target: string | null } | undefined;
    if (row?.target == null) return row?.target;
    return JSON.parse(row.target) as PushTarget;
  }

  async updatePushTarget(installId: string, update: PushUpdate, now: number): Promise<PushUpdateResult> {
    const { jti, issuedAt, target } = update;
    let result: PushUpdateResult = 'missing';
    this.db.transaction(() => {
      if (!this.db.prepare('SELECT id FROM installs WHERE id = ?').get(installId)) return;
      this.db
        .prepare('DELETE FROM push_updates WHERE install_id = ? AND received_at <= ?')
        .run(installId, now - PUSH_UPDATE_WINDOW_MS);
      if (
        this.db.prepare('SELECT jti FROM push_updates WHERE install_id = ? AND jti = ?').get(installId, jti)
      ) {
        result = 'replayed';
        return;
      }
      const current = this.db
        .prepare('SELECT issued_at FROM push_targets WHERE install_id = ?')
        .get(installId) as { issued_at: number } | undefined;
      if (current && issuedAt < current.issued_at) {
        result = 'out_of_order';
        return;
      }
      const { count } = this.db
        .prepare('SELECT COUNT(*) AS count FROM push_updates WHERE install_id = ?')
        .get(installId) as { count: number };
      if (count >= PUSH_UPDATES_PER_HOUR) {
        result = 'rate_limited';
        return;
      }
      this.db.prepare('INSERT INTO push_updates VALUES (?, ?, ?)').run(installId, jti, now);
      this.db
        .prepare(
          `INSERT INTO push_targets (install_id, target, issued_at) VALUES (?, ?, ?)
           ON CONFLICT(install_id) DO UPDATE SET target = excluded.target, issued_at = excluded.issued_at`,
        )
        .run(installId, target === null ? null : JSON.stringify(target), issuedAt);
      result = 'updated';
    });
    return result;
  }

  async putDevToken(tokenHash: string, installId: string, createdAt: number): Promise<void> {
    this.db
      .prepare('INSERT INTO dev_tokens (token_hash, install_id, created_at) VALUES (?, ?, ?)')
      .run(tokenHash, installId, createdAt);
  }

  async getDevTokenInstall(tokenHash: string): Promise<string | undefined> {
    const row = this.db.prepare('SELECT install_id FROM dev_tokens WHERE token_hash = ?').get(tokenHash) as
      { install_id: string } | undefined;
    return row?.install_id;
  }

  async putCatalog(installId: string, c: StoredCatalog): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO catalogs (install_id, hash, catalog, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(install_id) DO UPDATE SET hash = excluded.hash, catalog = excluded.catalog, updated_at = excluded.updated_at`,
      )
      .run(installId, c.hash, JSON.stringify(c.catalog), c.updatedAt);
  }

  async getCatalog(installId: string): Promise<StoredCatalog | undefined> {
    const row = this.db
      .prepare('SELECT hash, catalog, updated_at FROM catalogs WHERE install_id = ?')
      .get(installId) as { hash: string; catalog: string; updated_at: number } | undefined;
    if (!row) return undefined;
    return { hash: row.hash, catalog: JSON.parse(row.catalog), updatedAt: Number(row.updated_at) };
  }

  async putClient(c: ClientRecord): Promise<void> {
    this.db
      .prepare('INSERT OR REPLACE INTO clients (client_id, record) VALUES (?, ?)')
      .run(c.clientId, JSON.stringify(c));
  }

  async getClient(clientId: string): Promise<ClientRecord | undefined> {
    const row = this.db.prepare('SELECT record FROM clients WHERE client_id = ?').get(clientId) as
      { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ClientRecord) : undefined;
  }

  async putGrant(g: GrantRecord): Promise<void> {
    this.db
      .prepare('INSERT OR REPLACE INTO grants (grant_id, install_id, record, revoked_at) VALUES (?, ?, ?, ?)')
      .run(g.grantId, g.installId, JSON.stringify(g), g.revokedAt ?? null);
  }

  async getGrant(grantId: string): Promise<GrantRecord | undefined> {
    const row = this.db.prepare('SELECT record, revoked_at FROM grants WHERE grant_id = ?').get(grantId) as
      { record: string; revoked_at: number | null } | undefined;
    return row ? grant(row) : undefined;
  }

  async listGrants(installId: string): Promise<GrantRecord[]> {
    const rows = this.db
      .prepare('SELECT record, revoked_at FROM grants WHERE install_id = ? AND revoked_at IS NULL')
      .all(installId) as { record: string; revoked_at: number | null }[];
    return rows.map(grant);
  }

  async revokeGrant(grantId: string, at: number): Promise<void> {
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
        .run(at, grantId);
      this.db.prepare('DELETE FROM codes WHERE grant_id = ?').run(grantId);
      this.db.prepare('DELETE FROM tokens WHERE grant_id = ?').run(grantId);
    });
  }

  async putCode(codeHash: string, code: CodeRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO codes (code_hash, grant_id, record) VALUES (?, ?, ?)')
      .run(codeHash, code.grantId, JSON.stringify(code));
  }

  async consumeCode(codeHash: string, at: number) {
    const row = this.db.prepare('SELECT record, used_at FROM codes WHERE code_hash = ?').get(codeHash) as
      { record: string; used_at: number | null } | undefined;
    if (!row) return undefined;
    const first = this.db
      .prepare('UPDATE codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
      .run(at, codeHash);
    return { code: JSON.parse(row.record) as CodeRecord, firstUse: first.changes === 1 };
  }

  async putToken(tokenHash: string, t: TokenRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO tokens (token_hash, grant_id, kind, record) VALUES (?, ?, ?, ?)')
      .run(tokenHash, t.grantId, t.kind, JSON.stringify(t));
  }

  async getToken(tokenHash: string): Promise<TokenRecord | undefined> {
    const row = this.db.prepare('SELECT record FROM tokens WHERE token_hash = ?').get(tokenHash) as
      { record: string } | undefined;
    return row ? (JSON.parse(row.record) as TokenRecord) : undefined;
  }

  async consumeRefresh(tokenHash: string, at: number) {
    const row = this.db
      .prepare("SELECT record FROM tokens WHERE token_hash = ? AND kind = 'refresh'")
      .get(tokenHash) as { record: string } | undefined;
    if (!row) return undefined;
    const first = this.db
      .prepare('UPDATE tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
      .run(at, tokenHash);
    return { token: JSON.parse(row.record) as TokenRecord, firstUse: first.changes === 1 };
  }

  async deleteToken(tokenHash: string): Promise<void> {
    this.db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(tokenHash);
  }
}

function grant(row: { record: string; revoked_at: number | null }): GrantRecord {
  const g = JSON.parse(row.record) as GrantRecord;
  if (row.revoked_at !== null) g.revokedAt = row.revoked_at;
  else delete g.revokedAt;
  return g;
}
