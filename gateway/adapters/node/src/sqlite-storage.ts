import { DatabaseSync } from 'node:sqlite';
import { SqliteGatewayStorage } from '@doorbell-mcp/gateway-core';

/** SQLite storage for the Node adapter. */
export class SqliteStorage extends SqliteGatewayStorage {
  private readonly connection: DatabaseSync;

  constructor(path: string) {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    super({
      exec: (query) => db.exec(query),
      prepare: (query) => db.prepare(query),
      transaction(callback) {
        db.exec('BEGIN IMMEDIATE');
        try {
          callback();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    });
    this.connection = db;
  }

  close(): void {
    this.connection.close();
  }
}
