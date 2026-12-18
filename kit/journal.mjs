// The effect journal: every side effect the app causes, keyed by a stable business key
// (e.g. "refund:<ticket>:<line>"), kept in the product's shared state dir so every version sees it.
// A key that already succeeded is never sent again; the world also gets a deterministic idempotency_key.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import crypto from 'node:crypto';

export function openJournal(stateDir) {
  const db = new DatabaseSync(path.join(stateDir, 'app.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000;
  CREATE TABLE IF NOT EXISTS effects (key TEXT PRIMARY KEY, tool TEXT, args_json TEXT, result_json TEXT, status TEXT, version TEXT, request_id TEXT, at TEXT);
  CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY, subject TEXT, operation TEXT, amount_cents INTEGER, request_key TEXT,
    decision TEXT, decided_event TEXT, requested_at TEXT, decided_at TEXT, meta_json TEXT);
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS reads (h TEXT PRIMARY KEY, v TEXT);`);
  const q = {
    getEffect: db.prepare('SELECT * FROM effects WHERE key=?'),
    claim: db.prepare("INSERT OR IGNORE INTO effects (key,tool,args_json,status,version,request_id,at) VALUES (?,?,?,'pending',?,?,?)"),
    done: db.prepare('UPDATE effects SET status=?, result_json=?, at=? WHERE key=?'),
    unclaim: db.prepare("DELETE FROM effects WHERE key=? AND status='pending'"),
    kvGet: db.prepare('SELECT v FROM kv WHERE k=?'),
    kvSet: db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v'),
    apGet: db.prepare('SELECT * FROM approvals WHERE approval_id=?'),
    apIns: db.prepare('INSERT OR IGNORE INTO approvals (approval_id,subject,operation,amount_cents,request_key,requested_at,meta_json) VALUES (?,?,?,?,?,?,?)'),
    apDecide: db.prepare('UPDATE approvals SET decision=?, decided_event=?, decided_at=? WHERE approval_id=? AND decision IS NULL'),
    apBySubject: db.prepare('SELECT * FROM approvals WHERE subject=? ORDER BY requested_at'),
    readGet: db.prepare('SELECT v FROM reads WHERE h=?'),
    readSet: db.prepare('INSERT OR IGNORE INTO reads(h,v) VALUES(?,?)'),
  };
  return { db, q };
}

export const idemKey = (productId, key) => crypto.createHash('sha256').update(`${productId}|${key}`).digest('hex').slice(0, 40);
