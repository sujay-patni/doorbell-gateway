import {
  b64urlEncode,
  CHALLENGE_TTL_MS,
  DEFAULT_REGISTRATION_LIMITS,
  MAX_OUTSTANDING_CHALLENGES,
  randomId,
  sha256Hex,
  utf8,
  type RegistrationBucket,
  type RegistrationState,
} from '@doorbell-mcp/gateway-core';

const HOUR_MS = 3_600_000;
const limits = {
  challenge: DEFAULT_REGISTRATION_LIMITS.challengesPerIpPerHour,
  install: DEFAULT_REGISTRATION_LIMITS.perIpPerHour,
  global: DEFAULT_REGISTRATION_LIMITS.globalPerHour,
};

export class DurableRegistrationState implements RegistrationState {
  private readonly storage: DurableObjectStorage;
  private readonly bucketKey: Promise<CryptoKey>;

  constructor(storage: DurableObjectStorage, bucketKey: Promise<CryptoKey>) {
    this.storage = storage;
    this.bucketKey = bucketKey;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS registration_challenges (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS registration_challenge_expiry ON registration_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS registration_limits (bucket TEXT PRIMARY KEY, hour INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS registration_limit_expiry ON registration_limits(hour);
    `);
  }

  async take(bucket: RegistrationBucket, key: string, now: number): Promise<boolean> {
    const hour = Math.floor(now / HOUR_MS);
    const digest = await crypto.subtle.sign('HMAC', await this.bucketKey, utf8(`${bucket}\n${hour}\n${key}`));
    const hash = b64urlEncode(new Uint8Array(digest));
    return (
      this.storage.sql
        .exec(
          `INSERT INTO registration_limits (bucket, hour, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1
       WHERE count < ?
       RETURNING count`,
          hash,
          hour,
          limits[bucket],
        )
        .toArray().length === 1
    );
  }

  async issue(now: number): Promise<{ challenge: string; expiresAt: number } | undefined> {
    const challenge = randomId('rch');
    const hash = await sha256Hex(challenge);
    const expiresAt = now + CHALLENGE_TTL_MS;
    return this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM registration_challenges WHERE expires_at < ?', now);
      if (
        this.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM registration_challenges')
          .one().count >= MAX_OUTSTANDING_CHALLENGES
      ) {
        return undefined;
      }
      this.storage.sql.exec('INSERT INTO registration_challenges VALUES (?, ?)', hash, expiresAt);
      return { challenge, expiresAt };
    });
  }

  async consume(challenge: string, now: number): Promise<boolean> {
    return (
      this.storage.sql
        .exec(
          'DELETE FROM registration_challenges WHERE hash = ? AND expires_at >= ? RETURNING hash',
          await sha256Hex(challenge),
          now,
        )
        .toArray().length === 1
    );
  }

  prune(now: number): void {
    this.storage.sql.exec('DELETE FROM registration_challenges WHERE expires_at < ?', now);
    this.storage.sql.exec('DELETE FROM registration_limits WHERE hour < ?', Math.floor(now / HOUR_MS));
  }
}
