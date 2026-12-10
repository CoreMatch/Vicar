import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import lockfile from 'proper-lockfile';

export function openDatabase(filename, schema) {
  const release = filename === ':memory:' ? () => {} : lockfile.lockSync(resolve(filename), { realpath: false });
  let db;
  try {
    db = new Database(filename);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(schema);
  } catch (error) {
    db?.close();
    release();
    throw error;
  }
  return { db, close() { try { db.close(); } finally { release(); } } };
}
