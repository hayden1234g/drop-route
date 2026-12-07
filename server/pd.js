// Productive Day link: after each change, put each day's gig-work gross (base pay + tips) and hours
// into Productive Day, so its Gig work card fills itself in from the orders logged here.
// Productive Day runs on the same Pi; set PD_URL to its address to turn this on.
// It only ever writes the gig card's gross and hours, and only for days that have orders or trips here
// (or had them before and lost them, which clears what this sent). Expenses are left to you.
const DAYS_BACK = 60;

export function makePdPush({ db, url, dayTotals, delay = 5000 }) {
  const state = { enabled: !!url, last_ok: null, last_error: null, days_sent: 0 };
  let timer = null, running = false, again = false;
  const kv = db.prepare('SELECT value FROM settings WHERE key = ?');
  const save = db.prepare("INSERT INTO settings (key, value) VALUES ('pd_sent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const sentBefore = () => { try { return JSON.parse(kv.get('pd_sent')?.value || '{}'); } catch { return {}; } };

  // What each recent day should say in Productive Day: { 'YYYY-MM-DD': { gross, hours } }.
  function wanted() {
    const since = new Date(Date.now() - DAYS_BACK * 864e5).toISOString().slice(0, 10);
    const dates = db.prepare(`SELECT date FROM orders WHERE deleted = 0 AND date >= ? UNION SELECT date FROM batches WHERE deleted = 0 AND date >= ?`)
      .all(since, since).map(r => r.date);
    const out = {};
    for (const d of dates) {
      const t = dayTotals(d);
      out[d] = { gross: +(t.pay + t.tips).toFixed(2), hours: t.hours ? +t.hours.toFixed(2) : null };
    }
    return out;
  }

  async function push() {
    if (!url) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const sent = sentBefore(), want = wanted();
      // Days sent before that have no orders now (deleted) go back to blank.
      for (const d of Object.keys(sent)) if (!(d in want) && sent[d].gross != null) want[d] = { gross: null, hours: sent[d].hours != null ? null : undefined };
      let n = 0;
      for (const [d, w] of Object.entries(want)) {
        const s = sent[d] || {};
        if ((s.gross ?? null) === w.gross && (w.hours === undefined || (s.hours ?? null) === w.hours)) continue;
        const gig = { gross: w.gross };
        // Hours only when a trip measured them (or to clear what this sent), so hours you typed stay.
        if (w.hours != null || (w.hours === null && s.hours != null)) gig.hours = w.hours;
        const r = await fetch(`${url.replace(/\/+$/, '')}/api/day/${d}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gig }) });
        if (!r.ok) throw new Error(`Productive Day answered HTTP ${r.status} for ${d}`);
        if (w.gross == null && w.hours == null) delete sent[d]; else sent[d] = { gross: w.gross, hours: gig.hours ?? s.hours ?? null };
        save.run(JSON.stringify(sent));
        n++;
      }
      state.last_ok = Date.now(); state.last_error = null; state.days_sent += n;
    } catch (e) {
      state.last_error = e.message;
      console.error('productive day:', e.message);
    } finally {
      running = false;
      if (again) { again = false; poke(); }
    }
  }
  function poke() { if (!url) return; clearTimeout(timer); timer = setTimeout(push, delay); }
  return { poke, pushNow: push, state };
}
