// SQLite storage, using Node's built-in node:sqlite (Node 22.13+), so there are no dependencies to install.
import { DatabaseSync } from 'node:sqlite';

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    -- One batch = one trip from the store: an offer you accepted, which may hold several orders.
    -- Miles and time live here, because you drive the route once for the whole batch.
    CREATE TABLE IF NOT EXISTS batches (
      id             TEXT PRIMARY KEY,
      date           TEXT NOT NULL,          -- YYYY-MM-DD, local
      store          TEXT NOT NULL DEFAULT '',
      offer_pay      REAL,                   -- batch pay as offered, before tips
      started_at     INTEGER,                -- ms epoch: accepted / arrived at store
      ended_at       INTEGER,                -- ms epoch: last drop-off
      miles          REAL,                   -- total driven, store -> last stop (from the route, or odometer)
      odometer_start REAL,
      odometer_end   REAL,
      note           TEXT NOT NULL DEFAULT '',
      updated        INTEGER NOT NULL,       -- ms epoch, last-write-wins for sync
      deleted        INTEGER NOT NULL DEFAULT 0
    );

    -- One order = one customer drop-off. Ids match the app's tip-log ids (L...).
    CREATE TABLE IF NOT EXISTS orders (
      id           TEXT PRIMARY KEY,
      batch_id     TEXT REFERENCES batches(id) ON DELETE SET NULL,
      date         TEXT NOT NULL,
      delivered_at INTEGER,
      customer     TEXT NOT NULL DEFAULT '',
      address      TEXT NOT NULL DEFAULT '',
      zip          TEXT NOT NULL DEFAULT '',
      lat          REAL,
      lon          REAL,
      store        TEXT NOT NULL DEFAULT '',
      items        INTEGER,                -- item count on the order
      pay          REAL,                   -- this order's base pay, if the app splits it out
      tip_initial  REAL,                   -- tip shown when you accepted
      tip          REAL,                   -- final tip after the customer could change it
      tags         TEXT NOT NULL DEFAULT '[]',  -- JSON array, same options as the Tips tab
      note         TEXT NOT NULL DEFAULT '',
      updated      INTEGER NOT NULL,
      deleted      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS orders_batch   ON orders(batch_id);
    CREATE INDEX IF NOT EXISTS orders_updated ON orders(updated);
    CREATE INDEX IF NOT EXISTS batches_updated ON batches(updated);
  `);
  return db;
}

export const BATCH_COLS = ['id', 'date', 'store', 'offer_pay', 'started_at', 'ended_at', 'miles', 'odometer_start', 'odometer_end', 'note', 'updated', 'deleted'];
export const ORDER_COLS = ['id', 'batch_id', 'date', 'delivered_at', 'customer', 'address', 'zip', 'lat', 'lon', 'store', 'items', 'pay', 'tip_initial', 'tip', 'tags', 'note', 'updated', 'deleted'];

const num = v => (v === '' || v == null || Number.isNaN(+v) ? null : +v);
const NUMERIC = new Set(['offer_pay', 'started_at', 'ended_at', 'miles', 'odometer_start', 'odometer_end', 'delivered_at', 'lat', 'lon', 'items', 'pay', 'tip_initial', 'tip']);

// Normalise an incoming record to the table's columns. Unknown keys are dropped.
export function clean(rec, cols) {
  const out = {};
  for (const c of cols) {
    let v = rec[c];
    if (c === 'tags') v = JSON.stringify(Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(';').map(s => s.trim()).filter(Boolean) : []);
    else if (c === 'updated') v = +v || Date.now();
    else if (c === 'deleted') v = v ? 1 : 0;
    else if (NUMERIC.has(c)) v = num(v);
    else if (c === 'batch_id') v = v || null;
    else v = v == null ? '' : String(v);
    out[c] = v;
  }
  if (!out.id) throw new Error('record is missing id');
  if (!out.date) out.date = new Date().toISOString().slice(0, 10);
  return out;
}

// Insert or update, keeping whichever copy has the newer `updated`.
export function upsert(db, table, cols, rec) {
  const ph = cols.map(c => '@' + c).join(', ');
  const set = cols.filter(c => c !== 'id').map(c => `${c} = excluded.${c}`).join(', ');
  return db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${ph})
    ON CONFLICT(id) DO UPDATE SET ${set} WHERE excluded.updated >= ${table}.updated`).run(rec).changes;
}

export const parseOrder = r => r && { ...r, tags: JSON.parse(r.tags || '[]'), deleted: !!r.deleted };
