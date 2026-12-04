// Trip mileage: geocode each stop (OpenStreetMap Nominatim), then ask OSRM for the driving
// distance of every leg. Both are free public services with no traffic data, so this is
// the typical driving route, not necessarily the exact one you took. Odometer beats it.
const UA = 'drop-route-server/0.1';
const NOMINATIM = process.env.DR_NOMINATIM || 'https://nominatim.openstreetmap.org';
const OSRM = process.env.DR_OSRM || 'https://router.project-osrm.org';
const M_PER_MILE = 1609.344;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered HTTP ${r.status}`);
  return r.json();
}

export async function geocode(address) {
  const j = await getJSON(`${NOMINATIM}/search?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(address)}`);
  if (!j.length) throw new Error(`couldn't find "${address}" on the map; add lat/lon for it`);
  return { lat: +j[0].lat, lon: +j[0].lon };
}

// stops: [{label, address, lat?, lon?}] in driving order. Returns the stops with coordinates and the miles per leg.
export async function measureRoute(stops) {
  if (stops.length < 2) throw new Error('a route needs at least two stops');
  const out = [];
  for (const s of stops) {
    if (s.lat != null && s.lon != null) { out.push(s); continue; }
    out.push({ ...s, ...(await geocode(s.address)) });
    await sleep(1100); // Nominatim allows 1 request per second
  }
  const coords = out.map(s => `${s.lon},${s.lat}`).join(';');
  const j = await getJSON(`${OSRM}/route/v1/driving/${coords}?overview=false`);
  if (j.code !== 'Ok') throw new Error(`routing failed: ${j.message || j.code}`);
  const legs = j.routes[0].legs.map((l, i) => ({ from: out[i].label, to: out[i + 1].label, miles: +(l.distance / M_PER_MILE).toFixed(2), minutes: Math.round(l.duration / 60) }));
  return { route: out, legs, miles: +legs.reduce((a, l) => a + l.miles, 0).toFixed(2) };
}
