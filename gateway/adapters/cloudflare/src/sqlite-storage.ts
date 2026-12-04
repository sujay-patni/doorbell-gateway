import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { SqliteGatewayStorage } from '@doorbell-mcp/gateway-core';

/** Gateway storage backed by the SQLite database attached to a Durable Object. */
export class DurableSqliteStorage extends SqliteGatewayStorage {
  constructor(storage: DurableObjectStorage) {
    super({
      exec: (query) => {
        storage.sql.exec(query);
      },
      prepare(query) {
        return {
          run(...params) {
            const cursor = storage.sql.exec(query, ...params);
            cursor.toArray();
            return { changes: cursor.rowsWritten };
          },
          get: (...params) => storage.sql.exec(query, ...params).next().value,
          all: (...params) => storage.sql.exec(query, ...params).toArray(),
        };
      },
      transaction: (callback) => storage.transactionSync(callback),
    });
  }
}
