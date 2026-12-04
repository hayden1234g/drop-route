// Drop Route backend: stores batches and orders, syncs with the phone, and reports earnings.
// No dependencies: node:http + node:sqlite. Run:  DR_TOKEN=some-long-secret node server/server.js
import { createServer } from 'node:http';
import { openDb, clean, upsert, parseOrder, BATCH_COLS, ORDER_COLS } from './db.js';

const PORT = +process.env.PORT || 8787;
const TOKEN = process.env.DR_TOKEN;
const ORIGIN = process.env.DR_ORIGIN || 'https://hayden1234g.github.io';
if (!TOKEN) { console.error('Set DR_TOKEN to a long random secret (the phone sends it as a Bearer token).'); process.exit(1); }

const db = openDb(process.env.DR_DB || new URL('./drop-route.db', import.meta.url).pathname);

// ---- earnings summary -------------------------------------------------------
// Totals per batch first (miles and time belong to the batch), then rolled up.
function stats(db, from = '0000-00-00', to = '9999-99-99') {
  const batches = db.prepare(`
    SELECT b.*, COUNT(o.id) AS n_orders, SUM(o.items) AS items,
           SUM(o.pay) AS order_pay, SUM(o.tip) AS tips, SUM(o.tip - o.tip_initial) AS tip_change
    FROM batches b LEFT JOIN orders o ON o.batch_id = b.id AND o.deleted = 0
    WHERE b.deleted = 0 AND b.date BETWEEN ? AND ?
    GROUP BY b.id ORDER BY b.date, b.started_at`).all(from, to);
  const loose = db.prepare(`SELECT COUNT(*) AS n, SUM(tip) AS tips, SUM(pay) AS pay FROM orders
    WHERE deleted = 0 AND batch_id IS NULL AND date BETWEEN ? AND ?`).get(from, to);

  const t = { batches: batches.length, orders: loose.n, items: 0, pay: loose.pay || 0, tips: loose.tips || 0, miles: 0, hours: 0 };
  const rows = batches.map(b => {
    // Prefer the batch's offer pay; fall back to the sum of per-order pay.
    const pay = b.offer_pay ?? b.order_pay ?? 0, tips = b.tips || 0;
    const miles = b.miles ?? (b.odometer_end != null && b.odometer_start != null ? b.odometer_end - b.odometer_start : null);
    const hours = b.started_at && b.ended_at ? (b.ended_at - b.started_at) / 36e5 : null;
    t.orders += b.n_orders; t.items += b.items || 0; t.pay += pay; t.tips += tips; t.miles += miles || 0; t.hours += hours || 0;
    const gross = pay + tips;
    return { id: b.id, date: b.date, store: b.store, orders: b.n_orders, items: b.items, pay, tips, gross, miles, hours,
      per_hour: hours ? gross / hours : null, per_mile: miles ? gross / miles : null,
      tip_change: b.tip_change };
  });
  const gross = t.pay + t.tips;
  return { from, to, totals: { ...t, gross, per_hour: t.hours ? gross / t.hours : null, per_mile: t.miles ? gross / t.miles : null,
    per_order: t.orders ? gross / t.orders : null }, batches: rows };
}

// ---- http -------------------------------------------------------------------
const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': ORIGIN,
    'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(body));
};
const readJson = req => new Promise((ok, bad) => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 5e6) req.destroy(); });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { bad(new Error('body is not JSON')); } }); req.on('error', bad);
});

const routes = {
  'GET /health': () => ({ ok: true }),

  // Phone -> server and server -> phone in one call.
  // Body: { since: <ms>, batches: [...], orders: [...] }  (deletes are records with deleted: true)
  // Reply: everything changed on the server after `since`, plus the new cursor.
  'POST /sync': async req => {
    const body = await readJson(req), now = Date.now();
    let written = 0;
    db.exec('BEGIN');
    try {
      for (const b of body.batches || []) written += upsert(db, 'batches', BATCH_COLS, clean(b, BATCH_COLS));
      for (const o of body.orders || []) written += upsert(db, 'orders', ORDER_COLS, clean(o, ORDER_COLS));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const since = +body.since || 0;
    return { ok: true, written, cursor: now,
      batches: db.prepare('SELECT * FROM batches WHERE updated > ?').all(since).map(b => ({ ...b, deleted: !!b.deleted })),
      orders: db.prepare('SELECT * FROM orders WHERE updated > ?').all(since).map(parseOrder) };
  },

  'GET /orders': (req, q) => ({ ok: true, orders: db.prepare(`SELECT * FROM orders WHERE deleted = 0 AND date BETWEEN ? AND ? ORDER BY date, delivered_at`)
    .all(q.get('from') || '0000-00-00', q.get('to') || '9999-99-99').map(parseOrder) }),

  'GET /stats': (req, q) => ({ ok: true, ...stats(db, q.get('from') || undefined, q.get('to') || undefined) }),
};

createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const url = new URL(req.url, 'http://x'), route = routes[`${req.method} ${url.pathname}`];
  if (!route) return send(res, 404, { ok: false, error: 'not found' });
  if (url.pathname !== '/health' && req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { ok: false, error: 'bad token' });
  try { send(res, 200, await route(req, url.searchParams)); }
  catch (e) { send(res, 400, { ok: false, error: e.message }); }
}).listen(PORT, () => console.log(`drop-route backend on :${PORT}`));
