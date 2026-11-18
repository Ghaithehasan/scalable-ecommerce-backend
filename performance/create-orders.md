# Local create-order benchmark

Run from the Main API repository, with Docker Desktop running:

```powershell
$env:K6_CREATE_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Performance customer password' -AsSecureString)).Password
npm.cmd run perf:orders:create -- --vus 20 --iterations 10 --label create-after-optimization
```

Add `--build` after changing application code to rebuild the Main API image.
The default account is `perf.v1.customer001@example.com`; override it with
`$env:K6_CREATE_EMAIL`. The existing performance seed must have created this
CUSTOMER account. Passwords and tokens are excluded from reports.

## What happens

1. Start the existing local Compose dependencies and temporarily use the
   performance overlay (API limit 20,000/minute).
2. Insert eight dedicated products in the Main database. Obtain IDs from its
   actual product sequence, skipping IDs already occupied in Inventory. Insert
   matching, ample stock in the separate Inventory database. Existing stock is
   never overwritten.
3. Log in once, create two warmup orders, then start 20 concurrent virtual clients.
   Each creates ten orders sequentially, with a unique Idempotency-Key per order
   and a 100ms pause between requests. This is 200 measured orders, not a fixed
   requests-per-second rate. All virtual clients share one CUSTOMER identity.
4. Verify real saved orders, ownership, item quantities, authoritative prices,
   completed operations, reservations and exact stock consumption in both DBs.
5. Save a readable JSON report to `performance/results/*-create-<label>.json` and
   restore the normal API rate-limit configuration, leaving application services
   running. The temporary k6 container exits and is removed.

Each run intentionally retains its new category, eight products, stock records,
and 202 orders including warmup. Repeating a run creates new test fixtures rather
than reusing or replenishing stock from previous runs. No existing data is deleted.
This runner targets the local `compose.local.yaml`, never Azure. Startup follows
Compose's existing dependency/migration jobs; it does not reset databases.

`--vus` accepts 1–40; `--iterations` accepts 1–50 (at most 2,000 measured orders).
An iteration means one POST per virtual client. Larger VUs increase concurrency;
larger iterations extend the test. Neither parameter guarantees a fixed rate.

## Reading the report

- `valid`: k6 and both database checks passed.
- `measured.requests`: POSTs during measurement; login and warmup are excluded.
- `failedRate`: failed HTTP/response checks as a fraction (0 means 0%).
- `rateLimited`: number of measured HTTP 429 responses.
- `latencyMs.p50/p95/p99`: 50%, 95%, and 99% of POSTs finished within these times.
- `verification`: includes warmup; 202 orders and 202 consumed units for defaults.
- `fixtures`: unique run identifier and synchronized product IDs.
- `environment.apiImage`: exact API image used for the measurement.

An invalid/partial run exits with an error. Failed requests are never discarded
from latency metrics. The default mode checks successful creation under ample
stock. Neither mode tests duplicate-key retries or distinct authenticated accounts.

## One-product stock race (10 units, 200 attempts)

```powershell
npm.cmd run perf:orders:create -- --stock-race --vus 20 --iterations 10 --label stock-race-10
```

Use the same `K6_CREATE_PASSWORD` environment variable as above. This mode creates
or reuses one dedicated product named `Stock race demo (10 units)`, and resets
only that product's available stock to 10 before each run. It does not change
other products' stock or old reservations. Run one benchmark at a time.

All 20 virtual clients use the same product ID; each sends ten orders requesting
one unit, with unique idempotency keys. There are no warmup orders in this mode.
The clients share one authenticated CUSTOMER account.

A passing result requires exactly 200 responses: 10 valid HTTP 201 creations,
190 HTTP 409 responses with the exact `Insufficient stock for product <id>`
message, no unexpected errors, and no HTTP 429. Expected stock conflicts are
not classified as unexpected failures. Latency includes both creations and
expected rejections, so do not compare these timings with the ample-stock test.

Both databases must confirm ten actual orders, ten reserved units, zero remaining
units, and 190 cancelled creation operations. Each run retains its ten successful
orders and the failed-operation audit records. Repeating the command explicitly
replenishes this demo product to 10 again; it does not cancel previous orders.
The JSON report contains the product ID, expected/actual counts, and DB checks.

## Small application optimization

`OrdersService.loadOrFail()` reads one primary key with all `items.product`
relations using `find({ where: { id }, relations: ... })` and takes the first
result. A primary key can match at most one order, so pagination is unnecessary.
The previous `findOne()` implicitly added pagination and made TypeORM issue a
DISTINCT-ID query followed by the relation query. A live local repository check
confirmed two SELECTs before versus one afterward, with items still loaded.
Order writes, transactions, stock reservation, pricing, ownership, and
idempotency rules are unchanged.

Compare reports with identical VUs/iterations. A short local run is a useful
measurement, not a guarantee of the same improvement on another machine.
