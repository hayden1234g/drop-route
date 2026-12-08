import { splitPays } from './db.js';
// One-way mirror: the Pi is the source of truth, and after every change it pushes a full snapshot to a
// Google Sheet through an Apps Script web app the owner deploys from that sheet (no Google login on the Pi).
// The script owns the Tips, Trips, Promos and Settings tabs and rewrites them on each push. It creates a
// Summary tab of formulas once and never touches it again, and it never touches any other tab.
const TZ = process.env.APP_TZ || 'America/Chicago';

// "2026-12-04 14:05" in local time, which Sheets reads as a date-time.
const localTime = ms => {
  if (!ms) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const v = x => (x == null ? '' : x);

export const TIPS_HEAD = ['id', 'date', 'customer', 'address', 'zip', 'store', 'pay', 'tip', 'tags', 'note', 'lat', 'lon', 'updated',
  'trip_id', 'delivered_at', 'items', 'missing_items', 'dwelling', 'floor', 'replied', 'tip_initial'];
export const TRIPS_HEAD = ['trip_id', 'date', 'store', 'start_time', 'end_time', 'route', 'miles_route', 'odometer_start', 'odometer_end', 'mpg', 'gas_price'];
export const PROMOS_HEAD = ['id', 'label', 'start_date', 'end_date', 'stores', 'tiers', 'orders_so_far', 'earned', 'still_available', 'next'];

// promoProgress comes from server.js so the sheet shows exactly what the app shows.
export function snapshot(db, settings, promoProgress) {
  const orders = db.prepare('SELECT * FROM orders WHERE deleted = 0 ORDER BY date, delivered_at, rowid').all();
  const batches = db.prepare('SELECT * FROM batches WHERE deleted = 0 ORDER BY date, started_at').all();
  const promos = db.prepare('SELECT * FROM promos WHERE deleted = 0 ORDER BY start_date').all();
  const pay = splitPays(orders); // paired orders show their share, not full pay and $0
  return {
    tips: orders.map(o => [o.id, o.date, o.customer, o.address, o.zip, o.store, v(pay.get(o.id)), v(o.tip), JSON.parse(o.tags || '[]').join('; '), o.note,
      v(o.lat), v(o.lon), o.updated, v(o.batch_id), localTime(o.delivered_at), v(o.items), v(o.missing_items), o.dwelling, v(o.floor),
      o.responsive == null ? '' : !!o.responsive, v(o.tip_initial)]),
    trips: batches.map(b => {
      const route = JSON.parse(b.route || '[]').map(s => s.label).join(' → ');
      return [b.id, b.date, b.store, localTime(b.started_at), localTime(b.ended_at), route, b.miles_source === 'route' || b.miles_source === 'manual' ? v(b.miles) : '',
        v(b.odometer_start), v(b.odometer_end), v(b.mpg ?? settings.mpg), v(b.gas_price ?? settings.gas_price)];
    }),
    promos: promos.map(p => {
      const g = promoProgress(p);
      const tiers = JSON.parse(p.tiers || '[]').map(t => `${t.orders} → $${t.amount}`).join(', ');
      return [p.id, p.label, p.start_date, v(p.end_date), g.stores.join(', '), tiers, g.orders, g.earned, g.still_available,
        g.next ? `${g.next.orders_to_go} more order${g.next.orders_to_go > 1 ? 's' : ''} → $${g.next.amount}` : 'all tiers reached'];
    }),
    settings: [['home_address', v(settings.home)], ['mpg', v(settings.mpg)], ['gas_price', v(settings.gas_price)], ['gas_price_date', v(settings.gas_price_date)],
      ['mirrored_at', localTime(Date.now())]],
  };
}

// Debounced pusher: call poke() after any write; it sends at most one snapshot every few seconds.
export function makeMirror({ getUrl, key, build, delay = 5000 }) {
  let timer = null, running = false, again = false;
  const state = { last_ok: null, last_error: null };
  async function push() {
    const url = getUrl();
    if (!url) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const r = await fetch(url, { method: 'POST', body: JSON.stringify({ key, action: 'mirror', ...build() }) }); // follows Apps Script's redirect
      const j = await r.json().catch(() => { throw new Error(`sheet answered HTTP ${r.status} with no JSON (deployed with access "Anyone"?)`); });
      if (!j.ok) throw new Error(j.error || 'sheet error');
      state.last_ok = Date.now(); state.last_error = null;
    } catch (e) {
      state.last_error = e.message; console.error('sheet mirror:', e.message);
      clearTimeout(timer); timer = setTimeout(push, 60e3); // retry in a minute
    } finally {
      running = false;
      if (again) { again = false; poke(); }
    }
  }
  function poke() { clearTimeout(timer); timer = setTimeout(push, delay); }
  return { poke, pushNow: push, state };
}

// The Apps Script the owner pastes into the sheet (Extensions → Apps Script), then deploys as a web app
// (Execute as: Me, Who has access: Anyone). The key is the only thing that lets a caller write.
export function scriptText(key) {
  return `// Drop Route mirror. The Pi pushes a full copy after every change.
// Owns the Tips, Trips, Promos and Settings tabs (rewritten each push). Summary is made once, then left alone.
// Add your own tabs for experiments: this script never touches them.
const KEY = ${JSON.stringify(key)};
const TIPS = ${JSON.stringify(TIPS_HEAD)};
const TRIPS = ${JSON.stringify(TRIPS_HEAD)}.concat(['miles', 'gas_cost', 'orders', 'pay', 'tips', 'tips_pending', 'gross', 'net', 'hours', 'per_hour', 'per_mile']);
const PROMOS = ${JSON.stringify(PROMOS_HEAD)};

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function doGet() { return out_({ ok: true, msg: 'Drop Route mirror is running.' }); }

function tab_(name, head) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}
function write_(sh, rows, width) {
  const last = sh.getMaxRows();
  if (last > 1) sh.getRange(2, 1, last - 1, width).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, width).setValues(rows);
}

function doPost(e) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.key !== KEY) return out_({ ok: false, error: 'wrong key' });
    if (req.action === 'ping') return out_({ ok: true });
    if (req.action !== 'mirror') return out_({ ok: false, error: 'unknown action' });

    const tips = tab_('Tips', TIPS);
    tips.getRange('E:E').setNumberFormat('@');            // ZIPs stay text
    tips.getRange('G:H').setNumberFormat('$0.00'); tips.getRange('U:U').setNumberFormat('$0.00');
    write_(tips, req.tips, TIPS.length);

    const trips = tab_('Trips', TRIPS), n = req.trips.length;
    write_(trips, req.trips, ${TRIPS_HEAD.length});
    if (trips.getMaxRows() > 1) trips.getRange(2, ${TRIPS_HEAD.length + 1}, trips.getMaxRows() - 1, 11).clearContent();
    if (n) {
      const f = [];
      for (let r = 2; r < n + 2; r++) f.push([
        '=IF(AND(H' + r + '<>"",I' + r + '<>""),I' + r + '-H' + r + ',G' + r + ')',
        '=IF(OR(L' + r + '="",J' + r + '=""),"",L' + r + '/J' + r + '*K' + r + ')',
        '=COUNTIF(Tips!N:N,A' + r + ')',
        '=SUMIF(Tips!N:N,A' + r + ',Tips!G:G)',
        '=SUMIF(Tips!N:N,A' + r + ',Tips!H:H)',
        '=COUNTIFS(Tips!N:N,A' + r + ',Tips!H:H,"")',
        '=O' + r + '+P' + r,
        '=IF(M' + r + '="",R' + r + ',R' + r + '-M' + r + ')',
        '=IF(OR(D' + r + '="",E' + r + '=""),"",(E' + r + '-D' + r + ')*24)',
        '=IF(OR(T' + r + '="",T' + r + '=0),"",S' + r + '/T' + r + ')',
        '=IF(OR(L' + r + '="",L' + r + '=0),"",R' + r + '/L' + r + ')']);
      trips.getRange(2, ${TRIPS_HEAD.length + 1}, n, 11).setFormulas(f);
      trips.getRange('D:E').setNumberFormat('yyyy-mm-dd h:mm');
      trips.getRange('K:K').setNumberFormat('$0.00'); trips.getRange('M:M').setNumberFormat('$0.00');
      trips.getRange('O:P').setNumberFormat('$0.00'); trips.getRange('R:S').setNumberFormat('$0.00');
      trips.getRange('T:T').setNumberFormat('0.00'); trips.getRange('U:V').setNumberFormat('$0.00');
    }

    write_(tab_('Promos', PROMOS), req.promos, PROMOS.length);
    write_(tab_('Settings', ['setting', 'value']), req.settings, 2);
    summary_();
    return out_({ ok: true, tips: req.tips.length, trips: n, promos: req.promos.length });
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  } finally { lock.releaseLock(); }
}

// Built once; edit it freely afterwards. Delete the tab to get a fresh one on the next push.
function summary_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName('Summary')) return;
  const sh = ss.insertSheet('Summary');
  const T = (col, extra) => 'SUMIFS(Tips!$' + col + ':$' + col + ',Tips!$B:$B,">="&{c}$2' + (extra || '') + ')';
  const R = col => 'SUMIFS(Trips!$' + col + ':$' + col + ',Trips!$B:$B,">="&{c}$2)';
  const rows = [
    ['', 'This week', 'This month', 'All time'],
    ['from', '=TODAY()-WEEKDAY(TODAY(),3)', '=EOMONTH(TODAY(),-1)+1', '=DATE(2000,1,1)'],
    ['orders', '=COUNTIFS(Tips!$B:$B,">="&{c}$2)'],
    ['items', '=' + T('P')],
    ['pay', '=' + T('G')],
    ['tips', '=' + T('H')],
    ['tips pending', '=COUNTIFS(Tips!$B:$B,">="&{c}$2,Tips!$H:$H,"")'],
    ['promo bonuses', '=SUMIFS(Promos!$H:$H,Promos!$C:$C,">="&{c}$2)'],
    ['miles', '=' + R('L')],
    ['gas', '=' + R('M')],
    ['hours', '=' + R('T')],
    ['gross', '={c}5+{c}6+{c}8'],
    ['net', '={c}12-{c}10'],
    ['$/hour', '=IFERROR({c}13/{c}11,"")'],
    ['$/mile', '=IFERROR({c}12/{c}9,"")'],
    ['$/order', '=IFERROR({c}12/{c}3,"")'],
  ].map((r, i) => i < 2 ? r : [r[0]].concat(['B', 'C', 'D'].map(c => r[1].split('{c}').join(c))));
  sh.getRange(1, 1, rows.length, 4).setValues(rows);
  sh.getRange('B2:D2').setNumberFormat('mmm d, yyyy');
  sh.getRange('B5:D6').setNumberFormat('$0.00'); sh.getRange('B8:D8').setNumberFormat('$0.00');
  sh.getRange('B9:D9').setNumberFormat('0.0'); sh.getRange('B10:D10').setNumberFormat('$0.00');
  sh.getRange('B11:D11').setNumberFormat('0.00'); sh.getRange('B12:D16').setNumberFormat('$0.00');

  const avg = (col, crit) => '=IFERROR(AVERAGEIFS(Tips!$H:$H,Tips!$H:$H,"<>",Tips!$' + col + ':$' + col + ',' + crit + '),"")';
  const cnt = (col, crit) => '=COUNTIFS(Tips!$H:$H,"<>",Tips!$' + col + ':$' + col + ',' + crit + ')';
  const groups = [
    ['Average tip by…', 'avg tip', 'tipped orders'],
    ['house', avg('R', '"house"'), cnt('R', '"house"')],
    ['apartment', avg('R', '"apartment"'), cnt('R', '"apartment"')],
    ['condo', avg('R', '"condo"'), cnt('R', '"condo"')],
    ['business', avg('R', '"business"'), cnt('R', '"business"')],
    ['customer replied', avg('T', 'TRUE'), cnt('T', 'TRUE')],
    ["customer didn't reply", avg('T', 'FALSE'), cnt('T', 'FALSE')],
    ['missing items', avg('Q', '">0"'), cnt('Q', '">0"')],
    ['nothing missing', avg('Q', '0'), cnt('Q', '0')],
  ];
  sh.getRange(19, 1, groups.length, 3).setValues(groups);
  sh.getRange(20, 2, groups.length - 1, 1).setNumberFormat('$0.00');
  sh.getRange('A1:D1').setFontWeight('bold'); sh.getRange('A19:C19').setFontWeight('bold');
  sh.getRange('A19').setNote('Blank tips are pending and left out of every average.');
  sh.autoResizeColumn(1);
}
`;
}
