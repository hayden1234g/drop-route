// Drop Route backend: stores batches, orders and bonus promos, syncs with the phone, measures trip
// miles, and reports earnings after gas.
// No dependencies: node:http + node:sqlite. Run:  DR_TOKEN=some-long-secret node server.js
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { openDb, clean, upsert, parseRow, getSettings, putSettings, BATCH_COLS, ORDER_COLS, PROMO_COLS } from './db.js';
import { measureRoute } from './route.js';
import { makeMirror, snapshot, scriptText } from './sheets.js';
import { makePdPush } from './pd.js';

const PORT = +process.env.PORT || 8787;
const TOKEN = process.env.DR_TOKEN;
const ORIGIN = process.env.DR_ORIGIN || 'https://hayden1234g.github.io';
if (!TOKEN) { console.error('Set DR_TOKEN to a long random secret (the phone sends it as a Bearer token).'); process.exit(1); }

const db = openDb(process.env.DR_DB || new URL('./drop-route.db', import.meta.url).pathname);
// The Sheet's key: lets the Pi write to the owner's sheet. Made once and kept in the database.
const kv = db.prepare('SELECT value FROM settings WHERE key = ?');
let SHEET_KEY = kv.get('sheet_key')?.value && JSON.parse(kv.get('sheet_key').value);
if (!SHEET_KEY) { SHEET_KEY = randomBytes(18).toString('hex'); db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('sheet_key', JSON.stringify(SHEET_KEY)); }
const TABLES = { batches: BATCH_COLS, orders: ORDER_COLS, promos: PROMO_COLS };

// ---- money ------------------------------------------------------------------
const tripMiles = b => b.miles ?? (b.odometer_end != null && b.odometer_start != null ? b.odometer_end - b.odometer_start : null);
// Gas for a trip = miles / mpg x $/gallon. Uses the trip's own mpg and price if set, else today's settings.
function gasCost(b, s) {
  const miles = tripMiles(b), mpg = b.mpg ?? s.mpg, price = b.gas_price ?? s.gas_price;
  return miles != null && mpg && price ? +(miles / mpg * price).toFixed(2) : null;
}

// How far along each promo is. Tiers are additive: 2 orders -> $10, then 3 orders -> $30 more.
// Only orders from the promo's stores count (any store if it lists none).
function promoProgress(p) {
  const tiers = JSON.parse(p.tiers || '[]').sort((a, b) => a.orders - b.orders);
  const stores = JSON.parse(p.stores || '[]').map(s => s.toLowerCase());
  const n = db.prepare(`SELECT store FROM orders WHERE deleted = 0 AND date >= ? AND date <= ?`).all(p.start_date, p.end_date || '9999-99-99')
    .filter(o => !stores.length || stores.some(s => o.store.toLowerCase().includes(s))).length;
  const earned = tiers.filter(t => n >= t.orders), next = tiers.find(t => n < t.orders);
  return { id: p.id, label: p.label, stores, start_date: p.start_date, end_date: p.end_date, orders: n,
    earned: earned.reduce((a, t) => a + t.amount, 0), still_available: tiers.filter(t => n < t.orders).reduce((a, t) => a + t.amount, 0),
    next: next ? { orders_to_go: next.orders - n, amount: next.amount } : null };
}

function stats(from = '0000-00-00', to = '9999-99-99') {
  const s = getSettings(db);
  const batches = db.prepare(`
    SELECT b.*, COUNT(o.id) AS n_orders, SUM(o.items) AS items, SUM(o.pay) AS order_pay,
           SUM(o.tip) AS tips, SUM(o.tip - o.tip_initial) AS tip_change, SUM(o.tip IS NULL) AS tips_pending
    FROM batches b LEFT JOIN orders o ON o.batch_id = b.id AND o.deleted = 0
    WHERE b.deleted = 0 AND b.date BETWEEN ? AND ?
    GROUP BY b.id ORDER BY b.date, b.started_at`).all(from, to);
  const loose = db.prepare(`SELECT COUNT(*) AS n, SUM(tip) AS tips, SUM(pay) AS pay FROM orders
    WHERE deleted = 0 AND batch_id IS NULL AND date BETWEEN ? AND ?`).get(from, to);

  const t = { batches: batches.length, orders: loose.n, items: 0, pay: loose.pay || 0, tips: loose.tips || 0, tips_pending: 0, miles: 0, hours: 0, gas: 0 };
  const rows = batches.map(b => {
    const pay = b.offer_pay ?? b.order_pay ?? 0, tips = b.tips || 0, miles = tripMiles(b), gas = gasCost(b, s);
    const hours = b.started_at && b.ended_at ? (b.ended_at - b.started_at) / 36e5 : null;
    t.orders += b.n_orders; t.items += b.items || 0; t.pay += pay; t.tips += tips; t.tips_pending += b.tips_pending || 0;
    t.miles += miles || 0; t.hours += hours || 0; t.gas += gas || 0;
    const gross = pay + tips, net = gas != null ? gross - gas : null;
    return { id: b.id, date: b.date, store: b.store, orders: b.n_orders, items: b.items, pay, tips, tips_pending: b.tips_pending, gross,
      miles, legs: JSON.parse(b.legs || '[]'), gas, net, hours,
      per_hour: hours ? (net ?? gross) / hours : null, per_mile: miles ? gross / miles : null, tip_change: b.tip_change };
  });
  // Promo money is counted on the day of the order that unlocked each tier would be more exact;
  // for now a promo counts in full if it started inside the range.
  const promos = db.prepare(`SELECT * FROM promos WHERE deleted = 0 AND start_date BETWEEN ? AND ?`).all(from, to).map(promoProgress);
  const bonus = promos.reduce((a, p) => a + p.earned, 0);
  const gross = t.pay + t.tips + bonus, net = gross - t.gas;
  return { from, to, settings: publicSettings(), totals: { ...t, bonus, gross, net,
      per_hour: t.hours ? net / t.hours : null, per_mile: t.miles ? gross / t.miles : null, per_order: t.orders ? gross / t.orders : null },
    batches: rows, promos };
}

// ---- Google Sheet mirror (one-way: Pi -> Sheet) --------------------------------
const publicSettings = () => { const s = getSettings(db); delete s.sheet_key; return s; };
const mirror = makeMirror({ getUrl: () => getSettings(db).sheet_url, key: SHEET_KEY, build: () => snapshot(db, getSettings(db), promoProgress) });

// ---- Productive Day (gig card fills itself in) -----------------------------------
const pd = makePdPush({ db, url: process.env.PD_URL, dayTotals: d => stats(d, d).totals });
const changed = () => { mirror.poke(); pd.poke(); };

// ---- trip miles -----------------------------------------------------------------
// home -> store -> each order in delivery order -> home, measured with OpenStreetMap/OSRM.
async function measureBatch(id, route) {
  const s = getSettings(db);
  const b = db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
  if (!b) throw new Error(`no batch ${id}`);
  let stops = route;
  if (!stops) {
    if (!s.home) throw new Error('set your home address first: POST /settings {"home": "..."}');
    const home = { label: 'Home', address: s.home, lat: s.home_lat ?? null, lon: s.home_lon ?? null };
    const orders = db.prepare('SELECT customer, address, lat, lon FROM orders WHERE batch_id = ? AND deleted = 0 ORDER BY delivered_at, rowid').all(id);
    if (!orders.length) throw new Error(`batch ${id} has no orders yet`);
    stops = [home, { label: b.store || 'Store', address: b.store_address || b.store, lat: b.store_lat, lon: b.store_lon },
      ...orders.map((o, i) => ({ label: `Order ${i + 1}`, address: o.address, lat: o.lat, lon: o.lon })), home];
  }
  const m = await measureRoute(stops);
  // Customer names and addresses stay out of the saved route labels; coordinates stay so it can be re-measured.
  db.prepare(`UPDATE batches SET route = ?, legs = ?, miles = ?, miles_source = 'route', mpg = COALESCE(mpg, ?), gas_price = COALESCE(gas_price, ?), updated = ? WHERE id = ?`)
    .run(JSON.stringify(m.route.map(r => ({ label: r.label, lat: r.lat, lon: r.lon }))), JSON.stringify(m.legs), m.miles, s.mpg ?? null, s.gas_price ?? null, Date.now(), id);
  changed();
  const nb = db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
  return { ok: true, miles: m.miles, legs: m.legs, gas: gasCost(nb, s) };
}
const measureQueue = new Set();
function measureLater(id) {
  if (measureQueue.has(id)) return;
  measureQueue.add(id);
  setTimeout(() => measureBatch(id).catch(e => console.error(`measure ${id}:`, e.message)).finally(() => measureQueue.delete(id)), 1000);
}

// ---- http -------------------------------------------------------------------
// The live page, plus local previews of it (everything still needs the token).
const allowOrigin = o => (o === ORIGIN || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o || '') ? o : ORIGIN);
const send = (res, code, body, origin) => {
  const text = typeof body === 'string';
  res.writeHead(code, { 'content-type': text ? 'text/plain; charset=utf-8' : 'application/json', 'access-control-allow-origin': allowOrigin(origin), vary: 'origin',
    'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' });
  res.end(text ? body : JSON.stringify(body));
};
const readJson = req => new Promise((ok, bad) => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 5e6) req.destroy(); });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { bad(new Error('body is not JSON')); } }); req.on('error', bad);
});
const range = q => [q.get('from') || '0000-00-00', q.get('to') || '9999-99-99'];

const routes = {
  'GET /health': () => ({ ok: true }),

  // Phone -> server and server -> phone in one call.
  // Body: { since: <ms>, batches: [...], orders: [...], promos: [...] }  (deletes are records with deleted: true)
  // Reply: everything changed on the server after `since`, plus the new cursor.
  'POST /sync': async req => {
    const body = await readJson(req), now = Date.now();
    let written = 0;
    db.exec('BEGIN');
    try {
      for (const [table, cols] of Object.entries(TABLES)) for (const r of body[table] || []) {
        // Keep columns the phone didn't send (e.g. a trip's measured miles), so a partial record never blanks them.
        const old = r.id ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(String(r.id)) : null;
        written += upsert(db, table, cols, clean(old ? { ...parseRow(old), ...r } : r, cols));
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (written) changed();
    for (const id of body.measure || []) measureLater(String(id));
    const since = +body.since || 0, out = { ok: true, written, cursor: now };
    for (const table of Object.keys(TABLES)) out[table] = db.prepare(`SELECT * FROM ${table} WHERE updated > ?`).all(since).map(parseRow);
    return out;
  },

  // { home: "address", mpg: 28, gas_price: 2.79 }  (any subset)
  'GET /settings': () => ({ ok: true, settings: publicSettings() }),
  'POST /settings': async req => { putSettings(db, await readJson(req)); changed(); return { ok: true, settings: publicSettings() }; },

  // Measure a trip: home -> store -> each order in delivery order -> home.
  // Body: { id, store_address? }  Uses the batch's orders (by delivered_at) and the home address in settings.
  // Or pass { id, route: [{label, address}, ...] } to give the stops yourself.
  // Body: { id } measures the batch from its orders; or { id, route: [{label, address, lat?, lon?}, ...] }.
  'POST /measure': async req => { const { id, route } = await readJson(req); return measureBatch(id, route); },

  // The Apps Script to paste into the sheet, and the mirror's health.
  'GET /sheet/script': () => scriptText(SHEET_KEY),
  'GET /sheet/status': () => ({ ok: true, url_set: !!getSettings(db).sheet_url, ...mirror.state }),
  'POST /sheet/push': async () => { await mirror.pushNow(); return { ok: !mirror.state.last_error, ...mirror.state }; },

  // Productive Day link: whether it's on and when it last sent; POST pushes now.
  'GET /pd/status': () => ({ ok: true, ...pd.state }),
  'POST /pd/push': async () => { await pd.pushNow(); return { ok: !pd.state.last_error, ...pd.state }; },

  'GET /orders': (req, q) => ({ ok: true, orders: db.prepare(`SELECT * FROM orders WHERE deleted = 0 AND date BETWEEN ? AND ? ORDER BY date, delivered_at`).all(...range(q)).map(parseRow) }),
  'GET /promos': () => ({ ok: true, promos: db.prepare('SELECT * FROM promos WHERE deleted = 0 ORDER BY start_date').all().map(promoProgress) }),
  'GET /stats': (req, q) => ({ ok: true, ...stats(...range(q)) }),
};

createServer(async (req, res) => {
  const o = req.headers.origin, reply = (code, body) => send(res, code, body, o);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': allowOrigin(o), vary: 'origin', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '86400' }); return res.end(); }
  const url = new URL(req.url, 'http://x'), route = routes[`${req.method} ${url.pathname}`];
  if (!route) return reply(404, { ok: false, error: 'not found' });
  if (url.pathname !== '/health' && req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { ok: false, error: 'bad token' });
  try { reply(200, await route(req, url.searchParams)); }
  catch (e) { reply(400, { ok: false, error: e.message }); }
}).listen(PORT, () => { console.log(`drop-route backend on :${PORT}`); pd.poke(); });
