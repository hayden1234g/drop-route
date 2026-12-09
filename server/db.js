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
      miles          REAL,                   -- total driven for the trip (home -> store -> stops -> home)
      miles_source   TEXT NOT NULL DEFAULT '',  -- 'route' (measured from stops), 'odometer' or 'manual'
      odometer_start REAL,
      odometer_end   REAL,
      route          TEXT NOT NULL DEFAULT '[]', -- JSON: ordered stops [{label, address, lat, lon}], home first and last
      legs           TEXT NOT NULL DEFAULT '[]', -- JSON: measured miles for each leg, same order as route
      mpg            REAL,                   -- snapshot of settings when gas was costed, so old trips keep their numbers
      gas_price      REAL,                   -- $/gallon used for this trip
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
      missing_items INTEGER,               -- items the store didn't have
      dwelling     TEXT NOT NULL DEFAULT '',  -- 'house', 'apartment', 'condo', 'business'...
      floor        INTEGER,                -- for apartments: carry-up floor
      responsive   INTEGER,                -- did the customer answer messages? 1 yes, 0 no, NULL didn't need to ask
      pay          REAL,                   -- this order's base pay, if the app splits it out
      tip_initial  REAL,                   -- tip shown when you accepted
      tip          REAL,                   -- final tip after the customer could change it
      tags         TEXT NOT NULL DEFAULT '[]',  -- JSON array, same options as the Tips tab
      note         TEXT NOT NULL DEFAULT '',
      updated      INTEGER NOT NULL,
      deleted      INTEGER NOT NULL DEFAULT 0
    );
    -- Bonus promotions, e.g. "2 orders -> $10, 3 orders -> $30 more". Progress is counted from orders.
    CREATE TABLE IF NOT EXISTS promos (
      id         TEXT PRIMARY KEY,
      label      TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,              -- orders delivered on/after this count
      end_date   TEXT,                       -- last day it counts; NULL = no deadline known
      tiers      TEXT NOT NULL DEFAULT '[]', -- JSON [{orders: 2, amount: 10}, {orders: 3, amount: 30}], amounts are additive
      stores     TEXT NOT NULL DEFAULT '[]', -- JSON list of store names that count; empty = any store. Matched as a case-insensitive substring of the order's store.
      note       TEXT NOT NULL DEFAULT '',
      updated    INTEGER NOT NULL,
      deleted    INTEGER NOT NULL DEFAULT 0
    );

    -- Single-user settings: home address, car mpg, default gas price.
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE INDEX IF NOT EXISTS orders_batch   ON orders(batch_id);
    CREATE INDEX IF NOT EXISTS orders_updated ON orders(updated);
    CREATE INDEX IF NOT EXISTS batches_updated ON batches(updated);
  `);
  // Columns added after the first version: add them to older databases.
  const add = (table, col, type) => { if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); };
  add('batches', 'store_address', "TEXT NOT NULL DEFAULT ''");
  add('batches', 'store_lat', 'REAL');
  add('batches', 'store_lon', 'REAL');
  return db;
}

export const BATCH_COLS = ['id', 'date', 'store', 'store_address', 'store_lat', 'store_lon', 'offer_pay', 'started_at', 'ended_at', 'miles', 'miles_source', 'odometer_start', 'odometer_end', 'route', 'legs', 'mpg', 'gas_price', 'note', 'updated', 'deleted'];
export const ORDER_COLS = ['id', 'batch_id', 'date', 'delivered_at', 'customer', 'address', 'zip', 'lat', 'lon', 'store', 'items', 'missing_items', 'dwelling', 'floor', 'responsive', 'pay', 'tip_initial', 'tip', 'tags', 'note', 'updated', 'deleted'];
export const PROMO_COLS = ['id', 'label', 'start_date', 'end_date', 'tiers', 'stores', 'note', 'updated', 'deleted'];
const JSON_COLS = new Set(['route', 'legs', 'tiers', 'stores']);

const num = v => (v === '' || v == null || Number.isNaN(+v) ? null : +v);
const NUMERIC = new Set(['store_lat', 'store_lon', 'offer_pay', 'started_at', 'ended_at', 'miles', 'odometer_start', 'odometer_end', 'mpg', 'gas_price', 'delivered_at', 'lat', 'lon', 'items', 'missing_items', 'floor', 'pay', 'tip_initial', 'tip']);

// Normalise an incoming record to the table's columns. Unknown keys are dropped.
export function clean(rec, cols) {
  const out = {};
  for (const c of cols) {
    let v = rec[c];
    if (c === 'tags') v = JSON.stringify(Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(';').map(s => s.trim()).filter(Boolean) : []);
    else if (JSON_COLS.has(c)) v = JSON.stringify(Array.isArray(v) ? v : typeof v === 'string' && v ? JSON.parse(v) : []);
    else if (c === 'responsive') v = v == null || v === '' ? null : v === true || v === 1 || v === '1' || v === 'yes' ? 1 : 0;
    else if (c === 'end_date') v = v || null;
    else if (c === 'updated') v = +v || Date.now();
    else if (c === 'deleted') v = v ? 1 : 0;
    else if (NUMERIC.has(c)) v = num(v);
    else if (c === 'batch_id') v = v || null;
    else v = v == null ? '' : String(v);
    out[c] = v;
  }
  if (!out.id) throw new Error('record is missing id');
  if ('date' in out && !out.date) out.date = new Date().toISOString().slice(0, 10);
  return out;
}

// Insert or update, keeping whichever copy has the newer `updated`.
export function upsert(db, table, cols, rec) {
  const ph = cols.map(c => '@' + c).join(', ');
  const set = cols.filter(c => c !== 'id').map(c => `${c} = excluded.${c}`).join(', ');
  return db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${ph})
    ON CONFLICT(id) DO UPDATE SET ${set} WHERE excluded.updated >= ${table}.updated`).run(rec).changes;
}

// Rows out of SQLite -> plain JSON for the phone.
export const parseRow = r => {
  if (!r) return r;
  const o = { ...r, deleted: !!r.deleted };
  for (const k of ['tags', ...JSON_COLS]) if (k in o) o[k] = JSON.parse(o[k] || '[]');
  if ('responsive' in o && o.responsive != null) o.responsive = !!o.responsive;
  return o;
};

export const SETTING_KEYS = ['home', 'home_lat', 'home_lon', 'mpg', 'gas_price', 'gas_price_date', 'sheet_url'];
export const getSettings = db => Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, JSON.parse(r.value)]));
export function putSettings(db, obj) {
  const st = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(obj)) if (SETTING_KEYS.includes(k)) st.run(k, JSON.stringify(v));
  return getSettings(db);
}

// Paired orders: Shipt sometimes puts a trip's whole pay on one order and $0 on the other(s).
// For per-order stats, spread it evenly over the trip's orders, to the cent (leftover cents go
// to the earliest drop-offs). Only when exactly one order in the trip has pay and every other
// one is an explicit 0; a blank pay means "not entered yet" and is left alone.
// Returns Map(order id -> pay to use for stats). Trip and day totals are unchanged.
export function splitPays(orders) {
  const out = new Map(), trips = new Map();
  for (const o of orders) {
    out.set(o.id, o.pay ?? null);
    if (o.batch_id) { if (!trips.has(o.batch_id)) trips.set(o.batch_id, []); trips.get(o.batch_id).push(o); }
  }
  for (const list of trips.values()) {
    if (list.length < 2) continue;
    const paid = list.filter(o => o.pay != null && o.pay !== '' && +o.pay > 0);
    const zero = list.filter(o => o.pay != null && o.pay !== '' && +o.pay === 0);
    if (paid.length !== 1 || zero.length !== list.length - 1) continue;
    const cents = Math.round(+paid[0].pay * 100), n = list.length, base = Math.floor(cents / n);
    list.slice().sort((a, b) => (a.delivered_at ?? 0) - (b.delivered_at ?? 0))
      .forEach((o, i) => out.set(o.id, (base + (i < cents - base * n ? 1 : 0)) / 100));
  }
  return out;
}
