import {
  b64urlDecode,
  b64urlEncode,
  MAX_PENDING_PAIRINGS,
  randomBytes,
  sha256Hex,
  utf8,
  type PairingStore,
  type PendingPairing,
} from '@doorbell-mcp/gateway-core';

export function registryKeys(secret: string) {
  const raw = b64urlDecode(secret);
  if (raw.byteLength !== 32) throw new Error('PAIRING_STORAGE_KEY must be 32 random bytes in base64url');
  const master = crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const derive = async (purpose: string, algorithm: AesKeyGenParams | HmacKeyGenParams, usages: KeyUsage[]) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: utf8('doorbell-registry-v1'), info: utf8(purpose) },
      await master,
      algorithm,
      false,
      usages,
    );
  return {
    pairing: derive('pairing', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    registration: derive('registration', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
}

type StoredPairing = {
  expires_at: number;
  nonce: string;
  encrypted: string;
};

export class DurablePairingStore implements PairingStore {
  private readonly storage: DurableObjectStorage;
  private readonly key: Promise<CryptoKey>;

  constructor(storage: DurableObjectStorage, key: Promise<CryptoKey>) {
    this.storage = storage;
    this.key = key;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_pairings (
        hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, nonce TEXT NOT NULL, encrypted TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS oauth_pairing_expiry ON oauth_pairings(expires_at);
    `);
  }

  async put(pairing: PendingPairing, now: number): Promise<void> {
    if (pairing.expiresAt <= now) return;
    const hash = await sha256Hex(pairing.pairId);
    const nonce = randomBytes(12);
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad(hash, pairing.expiresAt) },
      await this.key,
      utf8(JSON.stringify(pairing)),
    );
    this.storage.transactionSync(() => {
      this.prune(now);
      this.storage.sql.exec(
        `INSERT INTO oauth_pairings VALUES (?, ?, ?, ?)
        ON CONFLICT(hash) DO UPDATE SET nonce = excluded.nonce, encrypted = excluded.encrypted`,
        hash,
        pairing.expiresAt,
        b64urlEncode(nonce),
        b64urlEncode(new Uint8Array(encrypted)),
      );
      this.storage.sql.exec(
        `DELETE FROM oauth_pairings WHERE hash IN (
          SELECT hash FROM oauth_pairings ORDER BY expires_at DESC, hash DESC LIMIT -1 OFFSET ?
        )`,
        MAX_PENDING_PAIRINGS,
      );
    });
  }

  async get(pairId: string, now: number): Promise<PendingPairing | undefined> {
    const hash = await sha256Hex(pairId);
    const row = this.storage.sql
      .exec<StoredPairing>(
        'SELECT expires_at, nonce, encrypted FROM oauth_pairings WHERE hash = ? AND expires_at > ?',
        hash,
        now,
      )
      .next().value;
    if (!row) return undefined;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64urlDecode(row.nonce), additionalData: aad(hash, row.expires_at) },
        await this.key,
        b64urlDecode(row.encrypted),
      );
      return JSON.parse(new TextDecoder().decode(plain)) as PendingPairing;
    } catch {
      // An unavailable or rotated key invalidates approval sessions and forces a new pairing.
      return undefined;
    }
  }

  async delete(pairId: string): Promise<void> {
    this.storage.sql.exec('DELETE FROM oauth_pairings WHERE hash = ?', await sha256Hex(pairId));
  }

  prune(now: number): void {
    this.storage.sql.exec('DELETE FROM oauth_pairings WHERE expires_at <= ?', now);
  }
}

function aad(hash: string, expiresAt: number) {
  return utf8(`${hash}\n${expiresAt}`);
}
