import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { initSchema } from './schema.js';

let dbInstance = null;

/**
 * Returns a singleton SQLite database connection (using built-in node:sqlite)
 * and ensures the schema is initialized.
 * @param {string} [customPath] Optional path override (e.g. ':memory:' for tests)
 * @returns {DatabaseSync}
 */
export function getDb(customPath) {
  if (customPath) {
    const db = new DatabaseSync(customPath);
    db.exec('PRAGMA foreign_keys = ON;');
    initSchema(db);
    return db;
  }

  if (!dbInstance) {
    dbInstance = new DatabaseSync(config.dbPath);
    dbInstance.exec('PRAGMA journal_mode = WAL;');
    dbInstance.exec('PRAGMA foreign_keys = ON;');
    initSchema(dbInstance);
  }
  return dbInstance;
}

export function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
