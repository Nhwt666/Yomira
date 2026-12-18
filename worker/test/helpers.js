// Test-only adapters: Durable Object SQLite storage on node:sqlite, and a fake env for the Worker.
import { DatabaseSync } from 'node:sqlite';
import { QuotaManager } from '../src/quota.js';

export function fakeStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec(query, ...params) {
        const stmt = db.prepare(query);
        const rows = /^\s*SELECT/i.test(query) ? stmt.all(...params) : (stmt.run(...params), []);
        return { toArray: () => rows };
      }
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

export function makeEnv({ ai, vars = {} } = {}) {
  const dob = new QuotaManager({ storage: fakeStorage() }, vars);
  const calls = [];
  return {
    ...vars,
    calls,
    AI: {
      async run(model, input) {
        calls.push({ model, input });
        return ai(model, input);
      }
    },
    QUOTA_MANAGER: {
      idFromName: () => 'global-v1',
      get: () => ({ fetch: (url, init) => dob.fetch(new Request(url, init)) })
    }
  };
}

export function makeExecCtx() {
  const pending = [];
  return { pending, waitUntil: (p) => pending.push(p) };
}
