import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  telegram_chat_id TEXT,
  telegram_username TEXT,
  tg_link_code TEXT,
  tg_link_expires INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  monitoring_enabled INTEGER NOT NULL DEFAULT 1,
  interval_sec INTEGER NOT NULL DEFAULT 300,
  notify_drop INTEGER NOT NULL DEFAULT 1,
  notify_restock INTEGER NOT NULL DEFAULT 1,
  notify_failure INTEGER NOT NULL DEFAULT 1,
  min_drop_pct REAL NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS phones (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, name COLLATE NOCASE)
);

-- One row per (retailer, product). Shared between users so a product is fetched once.
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY,
  retailer TEXT NOT NULL,
  ref TEXT NOT NULL,
  title TEXT,
  url TEXT,
  price REAL,
  mrp REAL,
  prev_price REAL,
  in_stock INTEGER,
  last_checked_at INTEGER,
  last_ok_at INTEGER,
  last_change_at INTEGER,
  last_error TEXT,
  last_error_code TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  failure_alerted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (retailer, ref)
);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY,
  phone_id INTEGER NOT NULL REFERENCES phones(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  target_price REAL,
  created_at INTEGER NOT NULL,
  UNIQUE (phone_id, source_id)
);

-- Only verified observations that changed price or stock are stored.
CREATE TABLE IF NOT EXISTS price_history (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  price REAL,
  mrp REAL,
  in_stock INTEGER
);
CREATE INDEX IF NOT EXISTS idx_history_source_ts ON price_history(source_id, ts);

-- Persistent queue. source_id is the primary key, so a source can never be queued twice.
CREATE TABLE IF NOT EXISTS jobs (
  source_id INTEGER PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  run_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  locked_until INTEGER,
  enqueued_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS retailers (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  phone_id INTEGER,
  source_id INTEGER,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  tg_status TEXT NOT NULL DEFAULT 'pending',
  tg_attempts INTEGER NOT NULL DEFAULT 0,
  tg_next_try INTEGER NOT NULL DEFAULT 0,
  tg_error TEXT,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_alerts_user_ts ON alerts(user_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_pending ON alerts(tg_status, tg_next_try);
`;

export function openDb(file) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  if (file !== ':memory:') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
