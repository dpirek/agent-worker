import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { taskDatabasePath } from './task-store.js';

// Separate tables allow an existing legacy database to be retained for audit.
export function createA2ATaskStore({ env = process.env } = {}) {
  const filename = taskDatabasePath(env);
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS a2a_tasks (id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS a2a_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, record TEXT NOT NULL);`);
  if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  return {
    path: filename,
    list() { return db.prepare('SELECT record FROM a2a_tasks ORDER BY rowid DESC').all().map(row => JSON.parse(row.record)); },
    get(id) { const row = db.prepare('SELECT record FROM a2a_tasks WHERE id = ?').get(id); return row ? JSON.parse(row.record) : null; },
    save(record) { db.prepare('INSERT INTO a2a_tasks VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record')
      .run(record.task.id, JSON.stringify(record)); },
    recordMessage(owner, message) {
      db.prepare('INSERT INTO a2a_messages (owner, record) VALUES (?, ?)').run(owner, JSON.stringify(message));
    },
    listMessages(owner, { before = 0, after = 0, limit = 100 } = {}) {
      const condition = before ? 'AND id < ?' : after ? 'AND id > ?' : '';
      const args = before || after ? [owner, before || after, limit + 1] : [owner, limit + 1];
      const rows = db.prepare(`SELECT id, record FROM a2a_messages WHERE owner = ? ${condition} ORDER BY id ${after ? 'ASC' : 'DESC'} LIMIT ?`).all(...args);
      const page = rows.slice(0, limit);
      if (!after) page.reverse();
      return { messages: page.map(row => ({ ...JSON.parse(row.record), id: row.id })), hasMore: rows.length > limit };
    },
    close() { db.close(); },
  };
}
