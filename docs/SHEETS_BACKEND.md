# Handoff: Google Sheets backend for Drop Route

This spec is for an agent picking up the work. Build what's below, check it against the acceptance list at the end, and ask the owner about anything under "Open questions" before guessing.

**This repo is public.** Never commit customer names, customer addresses or the owner's home address. Real data goes only in the owner's Google Sheet, or in `private/` (gitignored).

## Where things stand

- `index.html` is the whole app: a static page on GitHub Pages, running on the owner's Android phone. It plans delivery routes from order screenshots (on-device OCR) and logs each delivered order on the **Tips** tab, which is saved in the browser's localStorage.
- **A Sheets sync already exists.** The Tips tab generates a Google Apps Script (`scriptCode()` in `index.html`). The owner pastes it into a sheet and deploys it as a web app, and the page then POSTs `{key, action, upsert, del}` to it. Today it writes a single tab named `Tips` with these columns, in this order (`SHEET_COLS`):
  `id, date, customer, address, zip, store, pay, tip, tags, note, lat, lon, updated`
  The owner has not set up a sheet yet.
- `server/` holds a Node + SQLite backend (batches, orders, promos, settings, trip mileage, stats) that was going to run on the owner's home server. It's parked for now, but its schema (`server/db.js`) and math (`server/server.js`, `server/route.js`) are the reference for the Sheets version, so reuse its field names.

## Goal

Make the Google Sheet the backend for now. It should track every order, every trip (with miles and gas), bonus promos and earnings, and the phone app should write to it.

## Sheet layout

One spreadsheet, named "Drop Route", with five tabs. Build every derived number as a formula over the input cells, not a typed value.

### `Tips` (one row per order, written by the app)

Keep columns **A–M exactly as `SHEET_COLS` above** so existing sync and restore keep working. Add these columns to the right:

| Col | Field | Notes |
|---|---|---|
| N | `trip_id` | Links the order to a row on `Trips` |
| O | `delivered_at` | ISO date and time |
| P | `items` | Number of items on the order |
| Q | `missing_items` | Items the store was out of |
| R | `dwelling` | house / apartment / condo / business |
| S | `floor` | Carry-up floor for apartments |
| T | `replied` | TRUE if the customer answered messages, FALSE if not, blank if never asked |
| U | `tip_initial` | Tip shown when the order was accepted |

- A blank `tip` means **pending**, not $0. Averages must skip blanks.
- `pay` is base pay for that order.
- The current Apps Script only writes columns A–M (`HEAD.length`), so it leaves N onward alone. The new script must write A–U.

### `Trips` (one row per batch: home → store → each drop-off → home)

| Field | Input or formula |
|---|---|
| `trip_id`, `date`, `store` | Input |
| `start_time`, `end_time` | Input |
| `route` | Input, text such as "Home → Target Arboretum → Order 1 → Order 2 → Home" |
| `miles_route` | Input, from OSRM (see below) |
| `odometer_start`, `odometer_end` | Input, optional; later this comes from Home Assistant |
| `miles` | `=IF(AND(odometer_start<>"", odometer_end<>""), odometer_end - odometer_start, miles_route)` |
| `mpg`, `gas_price` | Input, copied from Settings when the trip is logged so old trips keep their numbers |
| `gas_cost` | `= miles / mpg * gas_price` |
| `orders` | `=COUNTIF(Tips!N:N, trip_id)` |
| `pay` | `=SUMIF(Tips!N:N, trip_id, Tips!G:G)` |
| `tips` | `=SUMIF(Tips!N:N, trip_id, Tips!H:H)` |
| `tips_pending` | Count of this trip's orders with a blank tip |
| `gross` | `= pay + tips` |
| `net` | `= gross - gas_cost` |
| `hours` | `= (end_time - start_time) * 24` |
| `per_hour` | `= net / hours`, blank if `hours` is blank |
| `per_mile` | `= gross / miles` |

Trip mileage comes from OpenStreetMap: geocode each stop with Nominatim, then sum the leg distances from OSRM `route/v1/driving/{lon,lat;...}`. `server/route.js` already implements this. Nominatim allows at most 1 request per second and needs a User-Agent. Apps Script `UrlFetchApp` can call both services, or the page can, since it already calls OSRM and Nominatim.

### `Promos`

| Field | Notes |
|---|---|
| `label`, `stores`, `start_date`, `end_date` | `stores` is a comma-separated list; an order counts only if its store matches one (case-insensitive substring). Blank means any store. |
| `tier1_orders`, `tier1_amount`, `tier2_orders`, `tier2_amount` | Tiers add up: reaching tier 2 pays both amounts |
| `orders_so_far` | Formula: count of `Tips` rows inside the dates whose store matches |
| `earned` | Formula: sum of the amounts for tiers reached |
| `next` | Formula: e.g. "1 more order → $30" |

### `Settings` (labeled inputs, one per row)

`home_address`, `mpg`, `gas_price`, `gas_price_date`. Formulas reference these cells, or named ranges for them.

### `Summary`

Totals for this week, this month and all time: orders, items, pay, tips, tips pending, promo bonuses earned, miles, gas, gross, net, $/hour, $/mile, $/order. Add a small table of average tip by `dwelling`, by `replied`, and with vs. without missing items. These are the questions the owner wants answered.

## Apps Script changes

Extend the script that `scriptCode()` generates. Don't replace the protocol, so phones already connected keep working:

- `upsert` and `del` keep targeting `Tips`, now covering columns A–U.
- Add `trips_upsert`, `trips_del`, `promos_upsert` and `promos_del`, keyed by `trip_id` and promo `id`.
- `get` returns `{rows, trips, promos, settings}`.
- When writing a row, the script must not overwrite formula columns on Trips and Promos. Either write only the input columns, or rebuild the formulas after each write.
- Keep the per-device `KEY` check and the `LockService` lock.

## App (`index.html`) changes

1. Add a **trip** concept: the stops planned and delivered together get one `trip_id`, with start and end time set automatically on the first and last ✓ Delivered.
2. Add a home address setting. Measure the trip route as home → store → stops in delivery order → home. The page already fetches OSRM matrices, so add a `route` call for the trip.
3. On each Tips entry, add fields for items, missing items, dwelling and floor, replied (yes / no / didn't ask) and tip when accepted.
4. Add Settings fields for MPG and gas price.
5. Add a Promos editor on the Tips tab (label, stores, dates, tiers) and show progress, e.g. "1 more order → $30".
6. The CSV import and export should include the new columns.

## Owner details

These are in the private handoff file the owner gives you separately: home address, car and MPG, store, gas price and the first day's data. Don't copy them into the repo.

## Later (not part of this task)

- **Odometer from Home Assistant.** The car is tracked in Home Assistant. Read the odometer each day to get actual miles, and flag days where odometer miles are well above route miles (personal driving mixed in). Needs the entity ID, and either a backend on the same network as Home Assistant or a remote Home Assistant URL plus a token.
- **Reading the Shipt app on the phone.** A read-only Android accessibility service, scoped to the Shipt app, that sends pay, tips and order details to the backend. First test whether Shipt's screens are readable, e.g. with Tasker plus AutoInput. Never auto-tap or auto-accept: that's what gets shopper accounts banned. Shipt has no public shopper API, and calling its private API risks the account.
- **Move to the home server.** The `server/` Node backend could replace Sheets once it runs on the owner's home server.

## Open questions for the owner

- Which stores do the current promos cover?
- Which car trim is it (it decides the MPG)? What gas price did they pay?
- How many items did the first day's Order 1 have?

## Acceptance checklist

- [ ] The sheet has Tips (A–U), Trips, Promos, Settings and Summary, with every derived number as a formula.
- [ ] An already-connected phone running the old app still syncs to the Tips tab without errors.
- [ ] Logging a test trip with 2 orders fills in Trips: orders, pay, tips, miles, gas cost, net, $/mile.
- [ ] A promo limited to another store does not count Target orders.
- [ ] A blank tip shows as pending and is left out of tip averages.
- [ ] No customer data or home address is committed to the repo.
