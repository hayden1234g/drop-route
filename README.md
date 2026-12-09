# Drop Route

Phone-friendly route planner for batched delivery orders. Live at https://hayden1234g.github.io/drop-route/

1. Enter your store address (or tap 📍 Here).
2. Add order screenshots (long scrolling screenshots are fine). Text is read on-device with Tesseract.js, and addresses plus delivery windows are pulled out. Edit anything it gets wrong.
3. **Find fastest route** tries every stop order (up to 9 stops; larger batches use a fast heuristic) and picks the one that finishes soonest while respecting delivery windows. Each minute late counts 5x.
4. Tap **Delivered** at each stop and the rest re-plan from there with fresh drive times.

**Tips tab:** each delivered stop is logged with the customer name read from the screenshot. Add pay and tip later. For a paired order (the trip's whole pay on one order and $0 on the other), stats and the sheet split the pay evenly across the trip's orders, to the cent; trip and day totals don't change. It shows average tip by ZIP (map), by store and by repeat customer, and flags repeat customers on new orders. Each order has tappable options (Replaced item, Tip was a %, Always does 20%, Left a note, etc., editable), and "Tips by option" compares average tips with and without each one. The log lives in the browser; connect a Google Sheet (Apps Script web app, the script is generated on the Tips tab with a per-device secret key) for automatic backup and restore, or use Export CSV.

**Texts tab:** stock messages to customers (starting to shop, out of stock, on my way, delivered), all editable, plus your own. `{name}`, `{store}` and `{me}` fill in from the tab: tap a customer from your current orders, or 💬 Text on a route stop. **Copy** puts the text on the clipboard to paste in the Shipt chat, and **Text** opens the phone's messaging app with it filled in. Nothing is sent automatically, and the texts stay on the phone.

**Shipt zones (Austin):** the Route map shows Shipt delivery zones as tinted patches (toggle with *Show Shipt zones*). **📍 Nearest zone to me** uses your phone's location: it tells you the zone you're in, or the closest one by straight-line distance to its edge if you're outside them all, plus the next closest zones and that zone's stores. Each stop shows its zone, the summary says which zone your last drop lands in, and a stop that geocodes outside every zone gets flagged as a likely wrong address. **Finish near** picks a zone to end the batch toward: the drive from the last stop to that zone's center counts in the route's time, so the order favors ending close to it (*Return to store* overrides it). Shipt doesn't publish borders, so each zone is the area nearest its estimated center, capped about 9 mi out; near a border, the Shipt app has the final word.

Drive times come from free OSRM (typical speeds, no traffic) unless you paste a Mapbox public token (`pk.…`) in Settings, which gives live traffic for up to 9 stops.

Single static `index.html`, with no backend. Local preview: launch.json entry `drop-route` (port 4816).

## Backend: home server + Google Sheet mirror

`server/` is a small Node server (Node 22.13+, no dependencies, SQLite) that runs on the owner's home server as the source of truth: orders (items, missing items, house/apartment and floor, whether the customer replied, tip when accepted), trips (home → store → drop-offs → home, measured with OpenStreetMap/OSRM, gas = miles ÷ mpg × $/gal) and bonus promos (store-limited, additive tiers). The page syncs to it when connected (Tips tab → Home server), keeping its own copy so nothing is lost offline.

After every change the server pushes a full copy to a Google Sheet through an Apps Script web app (one-way). The script (`GET /sheet/script`, or "Copy sheet script" in the app) owns the Tips, Trips, Promos and Settings tabs and rewrites them each push; it builds a Summary tab of formulas once and never touches other tabs. Trips' miles/gas/net/$ per hour/$ per mile are formulas.

Productive Day: when `PD_URL` is set (on the Pi, set by the deployer), the server also writes each day's gig money to Productive Day a few seconds after a change: `gross` = that day's pay + tips, and `hours` when a trip was measured. It covers the last 60 days, sends only days that changed, and clears a day whose orders were all deleted. Expenses in Productive Day are left alone. `GET /pd/status`, `POST /pd/push`.

```
cd server && DR_TOKEN=<long random secret> npm start     # :8787, db at server/drop-route.db
```

On the Pi it runs through pi-deployer like the other apps: CI checks every pull request, and when `main` passes it copies the commit to the `deploy` branch, which the deployer builds from the root `Dockerfile` (container port 8000, published on :4820, data in the `drop_route_data` volume, `DR_TOKEN` from `/config/env/drop-route.env`). `server/deploy.sh` is the older manual way and still works.

- `POST /sync` `{since, orders, batches, promos, measure}`: upserts (newer `updated` wins, deletes are `deleted: true`, fields left out keep their stored value), measures listed trips in the background, returns everything changed since `since`.
- `GET|POST /settings` `{home, home_lat, home_lon, mpg, gas_price, gas_price_date, sheet_url}`.
- `POST /measure` `{id}`: measure a trip now. `GET /stats?from&to`, `GET /promos`, `GET /orders`.
- `GET /sheet/script`, `GET /sheet/status`, `POST /sheet/push`, `GET /pd/status`, `POST /pd/push`. All but `/health` need `Authorization: Bearer <DR_TOKEN>`.

Real data (customers, home address) never goes in this public repo; `private/` is gitignored.
