# Local PostgreSQL read replica and fresh reads

## What is implemented

The local PostgreSQL 17 Primary now streams WAL to a second PostgreSQL 17 container. A `pg_basebackup` seeds the new standby from the existing cluster; it does not recreate either application database. Physical replication copies the whole cluster, including the logically separate Main and Inventory databases.

```mermaid
flowchart LR
    API[Main API] -->|writes, authentication, checkout prices, detail reads/cache fills| Primary[(postgres: Primary)]
    API --> Router[Explicit list-read router]
    Router -->|capture WAL barrier| Primary
    Router -->|standby has replayed barrier| Replica[(postgres-replica: read only)]
    Router -->|behind, down or query failure| Primary
    Primary -->|asynchronous WAL streaming| Replica
    Inventory[Inventory service] --> Primary
    API --> Redis[Existing product-display Redis cache]
```

Default TypeORM repositories and transactions still connect only to Primary. No global TypeORM read-routing switch was enabled. A separate, lazily initialized DataSource is used only by the explicit `ReplicaReadService`.

These list operations opt in:

- `OrdersService.findAll()` (existing ownership/status filters, pagination, joined relations and separate exact count preserved).
- `ProductsService.findAll()` (existing visibility/category filters and stock enrichment preserved).
- `CategoriesService.findAll()` (existing response, sorting and HTTP ETag behavior preserved).

Writes, migrations, current-user/JWT lookups, `ProductsService.findByIds(ids, manager?)`, order workflows, detail reads and Redis cache fills remain on Primary. Inventory's own connection/configuration was not changed to use the standby. Stock continues through the existing gRPC integration.

## How read-your-writes is enforced

For each opted-in read:

1. Connect to the replica pool (500 ms connection timeout); if unavailable, use Primary.
2. Capture `pg_current_wal_lsn()` from Primary. Completed earlier writes are included in this WAL barrier with the current normal PostgreSQL commit settings.
3. On the replica connection, require both `pg_is_in_recovery() = true` and `pg_last_wal_replay_lsn() >= barrier`.
4. If caught up, run all page queries on that same checked connection. Each ordinary read obtains a fresh snapshot after the replay check.
5. Otherwise run the original read on Primary immediately. Replica errors also fall back to Primary; a Primary failure still propagates.

There is no fixed-duration sticky timer, client cookie/header protocol, Redis consistency marker or distributed lock. Requests handled by different API processes use the same barrier rule. This requires one lightweight Primary query and one replica probe per eligible read; it prioritizes freshness over maximum offload. Heavy page/count reads can move to Replica while Primary still performs the barrier and authentication lookup.

For a normal nonempty orders page, the three existing catalogue/order data queries remain three; routing adds two fixed checks. This is constant overhead, not one extra query per order. Authentication and first-time pool initialization can add their own statements.

Assumptions: the configured replica is the standby of this Primary, and earlier writes have completed normally on that Primary. The local setup verifies matching PostgreSQL cluster system identifiers. Manual split-brain/failover and altered asynchronous durability settings are outside this implementation. This is not automatic failover.

The guarantee covers these routed database reads. Existing Redis display-cache races/outage invalidation limitations remain documented in `redis-product-cache.md`; this work does not claim to solve them. Keeping cache fills on Primary avoids adding replica lag to cached catalogue copies.

## Docker and safety

New services:

- `replication-setup`: one-shot role/physical-slot provisioning, safe to rerun.
- `postgres-replica`: standby using its own named `postgres-replica-data` volume.

Existing `postgres-data` remains mounted only on the Primary. The new shell script bootstraps into a staging directory on the new replica volume, then renames it after success. Cleanup is restricted by an exact PGDATA path guard to its own incomplete staging directory. Existing standby data is reused; unexpected existing data or a promoted standby is not silently overwritten.

The Primary uses an explicit local-Docker HBA file: local sockets retain their local access behavior; network clients use SCRAM. The dedicated `app_replicator` login has replication privileges and a separately generated password. No database or replica port is published on the host. The replication credential is stored only in ignored local `.env` and a mode-0600 passfile on the standby volume; it is not embedded in source or logged.

The `main_read_replica` physical slot retains WAL for the standby. `max_slot_wal_keep_size=512MB` limits retained WAL; an outage long enough to invalidate the slot can require rebuilding the standby from a new backup. Do not remove the Primary volume to do this. No automatic promotion/reseed of an existing standby is performed.

The API can fall back when the replica is behind or down. Full Compose startup still needs valid setup credentials and dependencies; starting the API alone with `--no-deps` permits Primary-only operation if replica initialization is failing. Remove `DB_REPLICA_HOST` from the API environment to disable read routing entirely.

Before changing Primary startup configuration, local `pg_dump -Fc` backups were saved under Inventory's ignored `.tmp/before-read-replica/main.dump` and `inventory.dump`. Keep backups private and outside Git.

## Files changed

Main repository (`e-commerce`):

| File | Change |
| --- | --- |
| `.env.example` | Optional replica host/port and credential overrides; host absent means Primary only. |
| `src/app.module.ts` | Register read-replica module; label Primary pool for diagnostics. |
| `src/common/database/read-replica.module.ts` | Export the explicit read router globally. |
| `src/common/database/replica-read.service.ts` | Separate pool, WAL freshness barrier, fallback and connection cleanup. |
| `src/orders/orders.service.ts` | Opt list reads into the router, retaining separate find/count. |
| `src/products/products.service.ts` | Opt product lists into the router; preserve Primary pricing/detail/cache paths. |
| `src/products/categories.service.ts` | Opt category lists into the router; writes remain Primary. |
| `test/test-harness.ts` | Existing mocked-DB HTTP tests use a passthrough read-router stub. |
| `test/categories-etag.e2e-spec.ts` | Same stub in its independent real-JWT test module. |
| `test/read-replica.e2e-spec.ts` | Routing/freshness/failure tests. |
| `scripts/verify-read-replica.cjs` | Repeatable local-only integration probe; normal mode is read-only. |
| `docs/read-replica.md` | This report and demo commands. |

Inventory repository (`inventory-service`):

| File | Change |
| --- | --- |
| `compose.local.yaml` | Configure Primary replication, new setup/standby services and volume, Main replica environment. |
| `.env.example` | Replication password setting. |
| `docker/replication/pg_hba.conf` | Local container authentication rules. |
| `docker/replication/setup-primary.sh` | Idempotent replication role/password and slot setup. |
| `docker/replication/start-replica.sh` | Safe initial backup, protected passfile and standby startup. |

Inventory's ignored `.env` received a generated `REPLICATION_PASSWORD`; this is not a source file to commit. No entity, migration, database schema, Inventory application code, order transaction/reservation/compensation logic or gRPC contract changed for this feature.

## Validation actually performed

```powershell
npm.cmd run test:e2e -- --runInBand read-replica.e2e-spec.ts orders.e2e-spec.ts products.e2e-spec.ts product-cache.e2e-spec.ts categories-etag.e2e-spec.ts
```

**5 suites, 99 tests passed.** The new router tests cover caught-up/lagged/non-standby states, connection and query failures, Primary failure propagation, connection release, reconnect cooldown, same-connection page queries and disabled mode. Existing HTTP/Redis/ETag tests use their mocked repositories and exercise application behavior.

```powershell
node.exe node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.build.json
```

Passed without diagnostics. The Docker Main build also passed.

Actual local PostgreSQL and compiled application checks:

| Check | Observed |
| --- | --- |
| Primary recovery state | `false` |
| Replica recovery state | `true` |
| Cluster system identifier | Same identifier on Primary and Replica |
| WAL sender | `main_read_replica`, `streaming`, `async` |
| Replica data | 500,000 orders and 1,250,000 order items |
| Router-selected backend | `pg_is_in_recovery() = true` when caught up |
| Attempted no-op UPDATE on direct standby connection | Rejected with SQLSTATE `25006`; transaction rolled back |
| Replay paused, temporary category committed through API | Row absent on standby; immediate category-list GET still saw it through Primary fallback |
| Orders GET while replica lagged | HTTP 200, 20 rows and correct total |
| Replica container stopped | Categories and orders GETs remained HTTP 200 via Primary |
| Replica resumed/restarted | Healthy; router used standby again; counts preserved |

Only a uniquely named temporary category was created and deleted through the existing API for the read-your-writes test. No existing business rows were removed or edited; the temporary insert advances the category ID sequence normally. Replay was resumed and the replica restarted in `finally` blocks. All application services are left running. No load test, migration execution, Git push or Azure deployment was performed.

## PowerShell startup

Run from the Inventory checkout. The local ignored `.env` has already been populated with the replication password. On another checkout, configure a separate strong `REPLICATION_PASSWORD` there before using Compose. Do not commit it.

```powershell
Set-Location -LiteralPath "E:\The Last Year\First Semester\تطبيقات الانترنت\inventory-service"
```

To start/update the database setup and standby while preserving existing volumes:

```powershell
docker compose -f compose.local.yaml up -d --wait --wait-timeout 180 postgres-replica
```

Build Main, then recreate the API without running migration jobs:

```powershell
docker compose -f compose.local.yaml build main-migrate
```

```powershell
docker compose -f compose.local.yaml up -d --no-deps --wait api
```

The usual whole-stack command remains valid and additionally runs any pending local migration jobs:

```powershell
docker compose -f compose.local.yaml up -d --build --force-recreate --wait --wait-timeout 180
```

Do not add `-v` or delete either PostgreSQL volume. Replica creation does not require rerunning the 500k seed.

## Interview demo and diagnostics

Show streaming on Primary:

```powershell
docker compose -f compose.local.yaml exec -T postgres psql -U postgres -d postgres -c "SELECT application_name, state, sync_state, replay_lsn FROM pg_stat_replication;"
```

Show the standby is in recovery, read-only, and contains the dataset:

```powershell
docker compose -f compose.local.yaml exec -T postgres-replica psql -U postgres -d ecommerce -c "SELECT pg_is_in_recovery(); SHOW transaction_read_only; SELECT count(*) FROM orders;"
```

Run the default read-only application probe. It checks actual routing, equal order counts and a write rejection within a rolled-back transaction:

```powershell
docker compose -f compose.local.yaml exec -T api node scripts/verify-read-replica.cjs
```

### Demonstrate read-your-writes under intentional lag

The following explicit demo pauses replay, creates one uniquely named temporary category through the API, proves it is absent on the standby but visible immediately through the Main API, deletes the temporary category, and resumes replay. No stock reservation or order checkout is performed. Use only the local demo environment; the script checks the local Docker hostnames and refuses other targets.

```powershell
$env:REPLICA_DEMO_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Performance manager password' -AsSecureString)).Password
```

```powershell
docker compose -f compose.local.yaml exec -T postgres-replica psql -U postgres -d postgres -c "SELECT pg_wal_replay_pause();"
```

```powershell
try { docker compose -f compose.local.yaml exec -T -e REPLICA_DEMO_PASSWORD -e REPLICA_CHECK_MODE=lagged api node scripts/verify-read-replica.cjs; if ($LASTEXITCODE -ne 0) { throw 'Replica consistency demo failed' } } finally { docker compose -f compose.local.yaml exec -T postgres-replica psql -U postgres -d postgres -c "SELECT pg_wal_replay_resume();" }
```

Expected: `rowExistsOnPausedReplica=false`, `selectedServerIsReplica=false`, `immediateHttpReadSawOwnWrite=true`. If the process is force-killed or terminal is closed, run the resume command explicitly. If fixture cleanup fails, remove only that uniquely named demo category using the returned ID and the normal API; do not run broad SQL deletes.

### Demonstrate replica-outage fallback

```powershell
docker compose -f compose.local.yaml stop postgres-replica
```

```powershell
try { docker compose -f compose.local.yaml exec -T -e REPLICA_DEMO_PASSWORD -e REPLICA_CHECK_MODE=outage api node scripts/verify-read-replica.cjs; if ($LASTEXITCODE -ne 0) { throw 'Replica fallback demo failed' } } finally { docker compose -f compose.local.yaml up -d --no-deps --wait postgres-replica }
```

Expected: category/order HTTP 200 and `selectedServerIsReplica=false`. After recovery, run normal mode again to show the router returns to the standby. Login throttling remains in place (5/minute), so do not repeatedly rerun authenticated demos in a tight loop.

```powershell
docker compose -f compose.local.yaml ps
```

Long-running services are API, Inventory, Redis, Primary and Replica. `replication-setup`, `main-migrate` and `inventory-migrate` are one-shot jobs; successful `Exited (0)` is normal.

## Operational limits

- Freshness barriers add fixed query overhead and retain a dependency on Primary. A Primary outage is not repaired by the standby; automatic failover is not implemented.
- Sustained writes or slow replay may move more reads back to Primary. Connection attempts are bounded at 500 ms; replica statements at 5 seconds. Requests may incur these bounds before fallback.
- Two PostgreSQL processes on the same laptop share CPU/RAM/disk. Replication proves the architecture but does not guarantee faster k6 results on that machine. Measure separately under the same workload before claiming a latency improvement.
- The copied cluster includes both logical databases and privileged data, so the replica must be protected like Primary. Database ownership/separation remains unchanged.
- The HBA and bootstrap scripts are local Docker configuration. Azure PostgreSQL read replicas need separate provisioning, credentials, network configuration and a review of the barrier assumptions/permissions. Nothing here configures Azure.
- The new read datasource never runs migrations or synchronizes schemas. Migrations remain Primary-only and propagate through WAL.
- Physical slots can require operational attention after long outages. Keep backups and monitor replay/retained WAL. Never automatically delete Primary data or promote an old standby.

References: [PostgreSQL 17 streaming replication](https://www.postgresql.org/docs/17/warm-standby.html), [pg_basebackup](https://www.postgresql.org/docs/17/app-pgbasebackup.html), [recovery and WAL functions](https://www.postgresql.org/docs/17/functions-admin.html), [TypeORM multiple data sources](https://typeorm.io/docs/data-source/multiple-data-sources/).
