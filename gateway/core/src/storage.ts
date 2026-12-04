import type { Catalog } from './catalog.ts';
import type { PushTarget } from './wake/targets.ts';

export const PUSH_UPDATE_WINDOW_MS = 3_600_000;
export const PUSH_UPDATES_PER_HOUR = 30;
export type PushUpdateResult = 'updated' | 'missing' | 'replayed' | 'out_of_order' | 'rate_limited';
export interface PushUpdate {
  jti: string;
  issuedAt: number;
  target: PushTarget | null;
}

export interface InstallRecord {
  id: string;
  appId: string;
  alg: 'ES256' | 'EdDSA';
  publicKeyJwk: JsonWebKey;
  createdAt: number;
  /** Last successful tunnel handshake (or registration). Drives idle-install expiry. */
  lastSeenAt?: number;
}

/** An OAuth client registered with Dynamic Client Registration. CIMD clients are fetched, not stored. */
export interface ClientRecord {
  clientId: string;
  name: string;
  redirectUris: string[];
  uri?: string;
  logoUri?: string;
  createdAt: number;
}

/** A grant the phone signed. `jws` is kept so the gateway can prove what the phone approved. */
export interface GrantRecord {
  grantId: string;
  installId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  jws: string;
  createdAt: number;
  revokedAt?: number;
}

export interface CodeRecord {
  grantId: string;
  installId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAt: number;
}

export interface TokenRecord {
  kind: 'access' | 'refresh';
  grantId: string;
  installId: string;
  clientId: string;
  resource: string;
  expiresAt: number;
}

export interface StoredCatalog {
  hash: string;
  catalog: Catalog;
  updatedAt: number;
}

/**
 * Everything the gateway keeps. Implementations store **no request or response content**: only these
 * records. Secrets (invite codes, tokens) are stored as SHA-256 hashes.
 */
export interface Storage {
  createInvite(codeHash: string, createdAt: number, expiresAt: number): Promise<void>;
  /** Marks the invite used. Returns false if unknown, expired or already used. */
  consumeInvite(codeHash: string, installId: string, now: number): Promise<boolean>;
  createInstall(record: InstallRecord): Promise<void>;
  getInstall(id: string): Promise<InstallRecord | undefined>;
  /** Undefined is the operator default. Null is an explicit signed clear. */
  getPushTarget(installId: string): Promise<PushTarget | null | undefined>;
  /** Atomically consume the signed nonce and apply the mutation under the rolling update limit. */
  updatePushTarget(installId: string, update: PushUpdate, now: number): Promise<PushUpdateResult>;
  /** Records a successful tunnel handshake. */
  touchInstall(id: string, at: number): Promise<void>;
  /**
   * Installs last seen (or created, if never seen) before `before`, at most `limit` of them, oldest first.
   */
  listIdleInstalls(before: number, limit: number): Promise<string[]>;
  /** Deletes an install with its catalog, development tokens, grants, codes and tokens. */
  deleteInstall(id: string): Promise<void>;
  putDevToken(tokenHash: string, installId: string, createdAt: number): Promise<void>;
  getDevTokenInstall(tokenHash: string): Promise<string | undefined>;
  putCatalog(installId: string, catalog: StoredCatalog): Promise<void>;
  getCatalog(installId: string): Promise<StoredCatalog | undefined>;

  putClient(client: ClientRecord): Promise<void>;
  getClient(clientId: string): Promise<ClientRecord | undefined>;

  putGrant(grant: GrantRecord): Promise<void>;
  getGrant(grantId: string): Promise<GrantRecord | undefined>;
  /** Active (not revoked) grants of an install. */
  listGrants(installId: string): Promise<GrantRecord[]>;
  /** Marks the grant revoked and deletes all its codes and tokens. */
  revokeGrant(grantId: string, at: number): Promise<void>;

  putCode(codeHash: string, code: CodeRecord): Promise<void>;
  /** Single use: returns the record and whether this was its first use; undefined if unknown. */
  consumeCode(codeHash: string, at: number): Promise<{ code: CodeRecord; firstUse: boolean } | undefined>;

  putToken(tokenHash: string, token: TokenRecord): Promise<void>;
  getToken(tokenHash: string): Promise<TokenRecord | undefined>;
  /** For refresh tokens: marks used; `firstUse` false means the token was replayed. */
  consumeRefresh(
    tokenHash: string,
    at: number,
  ): Promise<{ token: TokenRecord; firstUse: boolean } | undefined>;
  deleteToken(tokenHash: string): Promise<void>;
}

/** In-memory storage for tests and `doorbell dev`. */
export class MemoryStorage implements Storage {
  private readonly invites = new Map<string, { expiresAt: number; usedBy?: string }>();
  private readonly installs = new Map<string, InstallRecord>();
  private readonly pushTargets = new Map<string, PushUpdate>();
  private readonly pushUpdates = new Map<string, Map<string, number>>();
  private readonly devTokens = new Map<string, string>();
  private readonly catalogs = new Map<string, StoredCatalog>();
  private readonly clients = new Map<string, ClientRecord>();
  private readonly grants = new Map<string, GrantRecord>();
  private readonly codes = new Map<string, { code: CodeRecord; usedAt?: number }>();
  private readonly tokens = new Map<string, { token: TokenRecord; usedAt?: number }>();

  async createInvite(codeHash: string, _createdAt: number, expiresAt: number): Promise<void> {
    this.invites.set(codeHash, { expiresAt });
  }

  async consumeInvite(codeHash: string, installId: string, now: number): Promise<boolean> {
    const invite = this.invites.get(codeHash);
    if (!invite || invite.usedBy || invite.expiresAt < now) return false;
    invite.usedBy = installId;
    return true;
  }

  async createInstall(record: InstallRecord): Promise<void> {
    this.installs.set(record.id, record);
  }

  async getInstall(id: string): Promise<InstallRecord | undefined> {
    return this.installs.get(id);
  }

  async getPushTarget(installId: string): Promise<PushTarget | null | undefined> {
    return this.pushTargets.get(installId)?.target;
  }

  async updatePushTarget(installId: string, update: PushUpdate, now: number): Promise<PushUpdateResult> {
    if (!this.installs.has(installId)) return 'missing';
    const updates = this.pushUpdates.get(installId) ?? new Map<string, number>();
    for (const [nonce, receivedAt] of updates) {
      if (receivedAt <= now - PUSH_UPDATE_WINDOW_MS) updates.delete(nonce);
    }
    if (updates.has(update.jti)) return 'replayed';
    const current = this.pushTargets.get(installId);
    if (current && update.issuedAt < current.issuedAt) return 'out_of_order';
    if (updates.size >= PUSH_UPDATES_PER_HOUR) return 'rate_limited';
    updates.set(update.jti, now);
    this.pushUpdates.set(installId, updates);
    this.pushTargets.set(installId, update);
    return 'updated';
  }

  async touchInstall(id: string, at: number): Promise<void> {
    const install = this.installs.get(id);
    if (install) install.lastSeenAt = at;
  }

  async listIdleInstalls(before: number, limit: number): Promise<string[]> {
    return [...this.installs.values()]
      .map((i) => ({ id: i.id, seen: i.lastSeenAt ?? i.createdAt }))
      .filter((i) => i.seen < before)
      .sort((a, b) => a.seen - b.seen)
      .slice(0, limit)
      .map((i) => i.id);
  }

  async deleteInstall(id: string): Promise<void> {
    const grantIds = new Set(
      [...this.grants.values()].filter((g) => g.installId === id).map((g) => g.grantId),
    );
    for (const [k, v] of this.codes)
      if (v.code.installId === id || grantIds.has(v.code.grantId)) this.codes.delete(k);
    for (const [k, v] of this.tokens)
      if (v.token.installId === id || grantIds.has(v.token.grantId)) this.tokens.delete(k);
    for (const grantId of grantIds) this.grants.delete(grantId);
    for (const [k, owner] of this.devTokens) if (owner === id) this.devTokens.delete(k);
    this.catalogs.delete(id);
    this.pushTargets.delete(id);
    this.pushUpdates.delete(id);
    this.installs.delete(id);
  }

  async putDevToken(tokenHash: string, installId: string): Promise<void> {
    this.devTokens.set(tokenHash, installId);
  }

  async getDevTokenInstall(tokenHash: string): Promise<string | undefined> {
    return this.devTokens.get(tokenHash);
  }

  async putCatalog(installId: string, catalog: StoredCatalog): Promise<void> {
    this.catalogs.set(installId, catalog);
  }

  async getCatalog(installId: string): Promise<StoredCatalog | undefined> {
    return this.catalogs.get(installId);
  }

  async putClient(client: ClientRecord): Promise<void> {
    this.clients.set(client.clientId, client);
  }

  async getClient(clientId: string): Promise<ClientRecord | undefined> {
    return this.clients.get(clientId);
  }

  async putGrant(grant: GrantRecord): Promise<void> {
    this.grants.set(grant.grantId, grant);
  }

  async getGrant(grantId: string): Promise<GrantRecord | undefined> {
    return this.grants.get(grantId);
  }

  async listGrants(installId: string): Promise<GrantRecord[]> {
    return [...this.grants.values()].filter((g) => g.installId === installId && g.revokedAt === undefined);
  }

  async revokeGrant(grantId: string, at: number): Promise<void> {
    const g = this.grants.get(grantId);
    if (g && g.revokedAt === undefined) g.revokedAt = at;
    for (const [k, v] of this.codes) if (v.code.grantId === grantId) this.codes.delete(k);
    for (const [k, v] of this.tokens) if (v.token.grantId === grantId) this.tokens.delete(k);
  }

  async putCode(codeHash: string, code: CodeRecord): Promise<void> {
    this.codes.set(codeHash, { code });
  }

  async consumeCode(codeHash: string, at: number) {
    const entry = this.codes.get(codeHash);
    if (!entry) return undefined;
    const firstUse = entry.usedAt === undefined;
    entry.usedAt ??= at;
    return { code: entry.code, firstUse };
  }

  async putToken(tokenHash: string, token: TokenRecord): Promise<void> {
    this.tokens.set(tokenHash, { token });
  }

  async getToken(tokenHash: string): Promise<TokenRecord | undefined> {
    return this.tokens.get(tokenHash)?.token;
  }

  async consumeRefresh(tokenHash: string, at: number) {
    const entry = this.tokens.get(tokenHash);
    if (!entry || entry.token.kind !== 'refresh') return undefined;
    const firstUse = entry.usedAt === undefined;
    entry.usedAt ??= at;
    return { token: entry.token, firstUse };
  }

  async deleteToken(tokenHash: string): Promise<void> {
    this.tokens.delete(tokenHash);
  }
}
