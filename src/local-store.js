import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { newAccount, nextDue } from './store.js';

export class LocalStore {
  constructor(path = 'data/bhai.sqlite') {
    if (path !== ':memory:') mkdirSync('data', { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, phone TEXT UNIQUE, next_due TEXT)');
  }
  async get(id) {
    const row = this.db.prepare('SELECT version, state FROM accounts WHERE id = ?').get(id);
    return row ? { version: row.version, state: JSON.parse(row.state) } : null;
  }
  async create(id) { this.db.prepare('INSERT OR IGNORE INTO accounts (id,state) VALUES (?,?)').run(id, JSON.stringify(newAccount())); }
  async save(id, version, state) {
    return this.db.prepare('UPDATE accounts SET state=?,version=version+1,phone=?,next_due=? WHERE id=? AND version=?').run(JSON.stringify(state), state.phoneVerified ? state.phone : null, nextDue(state), id, version).changes === 1;
  }
  async findPhone(phone) {
    const row = this.db.prepare('SELECT id,version,state FROM accounts WHERE phone=?').get(phone);
    return row ? { ...row, state: JSON.parse(row.state) } : null;
  }
  async due(now) { return this.db.prepare('SELECT id FROM accounts WHERE next_due<=? LIMIT 30').all(now); }
}
