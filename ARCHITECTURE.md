# Tomato Live — Architecture

This document describes only what is implemented in this repository.

## System Overview

```mermaid
flowchart LR
  Clients["Clients\n(Customer / Restaurant / Rider / Admin)"] -->|"HTTP / JWT"| API["Express API\n(src/server.js, src/app.js)"]
  API -->|"pg.Pool (max: 10)"| PG["PostgreSQL\n(source of truth)"]
  API -->|"ioredis\n(GEO, ZSET, pub/sub, rate limit)"| Redis["Redis\n(Render Key Value)"]
  API -->|"enqueue after COMMIT"| Queue["BullMQ Queue\n(order-dispatch)"]
  Queue --> Worker["Dispatch Worker\n(src/worker.js or RUN_WORKER_INLINE=true\nvia src/modules/dispatch/workerRunner.js)"]
  Worker --> PG
  Worker --> Redis
  Redis -->|"shared subscriber hub\norder:<id>:tracking"| API
  API -->|"SSE (text/event-stream)"| Clients
  PSP["Payment Webhook Sender"] -->|"POST /api/payments/webhook\n(raw bytes + X-Signature)"| API
  API -->|"optional fetch (AbortController timeout)"| LLM["OpenAI-compatible LLM API\n(template fallback on failure/unset)"]
```

- **One deployable** with modules under `src/modules/`: `auth`, `eval`, `orders`, `payments`, `riders`, `dispatch`, `tracking`, `support`.
- **Worker execution:** Dispatch and offer expiry run only inside the BullMQ worker (`src/modules/dispatch/workerRunner.js`), never inside HTTP handlers. It runs either as a separate process (`npm run worker`) or inside the API process when `RUN_WORKER_INLINE=true` (using a dedicated BullMQ Redis connection).

## Data Model & Key Constraints

Defined across `src/db/migrations/001_initial_schema.sql`, `002_orders_state_machine.sql`, and `003_support_delay_reasons.sql`:

| Table | Purpose | Key Constraints / Indexes |
| :--- | :--- | :--- |
| `users` | All accounts (`customer`, `restaurant`, `rider`, `admin`) | `email UNIQUE`, `CHECK (role IN ('customer', 'restaurant', 'rider', 'admin'))` |
| `restaurants` | Restaurant profile & location | `owner_id REFERENCES users(id)`, `lat` in `[-90, 90]`, `lng` in `[-180, 180]` |
| `riders` | Rider capacity & active load | `user_id UNIQUE`, `capacity > 0`, `CHECK (load >= 0 AND load <= capacity)` |
| `orders` | Order lifecycle & totals | `total INTEGER CHECK (total >= 0)` (minor units), `status` CHECK (`PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`), `payment_status` CHECK (`pending`, `paid`, `failed`, `refunded`), `items JSONB` |
| `order_events` | Append-only audit log | `order_id REFERENCES orders(id) ON DELETE CASCADE`, index on `(order_id, created_at)` |
| `offers` | Dispatch offers to riders | `status` CHECK (`pending`, `accepted`, `rejected`, `expired`), partial unique index `idx_offers_one_pending_per_order ON offers (order_id) WHERE status = 'pending'` |
| `idempotency_keys` | Order creation idempotency | `UNIQUE (customer_id, key)`, stores `request_hash`, `response_status`, `response_body` |
| `webhook_events` | Payment webhook replay protection | `event_id TEXT NOT NULL UNIQUE` |
| `support_delay_logs` | Ops log of classified delay reasons | `reason` CHECK (`PAYMENT_PENDING`, `KITCHEN_SLOW`, `NO_RIDER_AVAILABLE`, `OFFERS_TIMING_OUT`, `TRAVEL_SLOW`, `ON_TIME`), `source` CHECK (`llm`, `fallback`) |
| `schema_migrations` | Applied migration tracking | `filename PRIMARY KEY` |

## Preventing Double Assignment & Capacity Violations

All concurrency safety is enforced in PostgreSQL transactions, row locks, conditional updates, and constraints (no in-memory locks):

1. **Single global lock order:** Every transaction touching an order locks the `orders` row first (`SELECT ... FROM orders WHERE id = $1 FOR UPDATE`), then operates on that order's `riders` and `offers` rows. Serializing on `orders` prevents deadlocks across dispatch, accept, expiry, and cancel/deliver.
2. **One pending offer per order:** `dispatchOrder` checks for an existing pending offer under the `orders` lock, and `idx_offers_one_pending_per_order` (`UNIQUE (order_id) WHERE status = 'pending'`) blocks duplicates at the database level (catching SQLSTATE `23505`).
3. **Atomic capacity reservation:** Dispatch reserves a rider slot with:
   ```sql
   UPDATE riders SET load = load + 1, updated_at = NOW()
   WHERE id = $1 AND load < capacity
   RETURNING id
   ```
   `CHECK (load >= 0 AND load <= capacity)` enforces the invariant as a hard backstop. Accept does **not** increment `load` again.
4. **Adaptive candidate widening:** `dispatchOrder` queries Redis `GEOSEARCH` with `COUNT 20`, widening to `100` then `500` only if no eligible free rider is found and Redis returned the full `limit` raw results. Riders with any prior offer row for that order (`SELECT rider_id FROM offers WHERE order_id = $1`, no status filter) are excluded across all tiers.
5. **Atomic accept:** `POST /api/riders/:id/offers/:offerId/accept` updates `offers` only when `status = 'pending' AND expires_at > NOW() AND rider_id = $2`, then sets `orders.rider_id` only when `rider_id IS NULL AND status = 'READY'`. Any failure rolls back and returns `409`.
6. **Exact-once load release:** `expireOffer` flips `pending -> expired` and releases load only if a row changed. `DELIVERED`/`CANCELLED` transitions use `UPDATE orders ... WHERE id = $2 AND status = $3` and release load for `orders.rider_id` and any expired pending offers' `rider_id` in the same transaction.

- **Late accept behaviour:** Accept enforces `AND expires_at > NOW()` using the **PostgreSQL clock**, not app memory or job timing. Even if the delayed BullMQ `expire-offer` job has not run yet, an accept after `expires_at` updates `0` rows, rolls back, and returns `409 OFFER_UNAVAILABLE`.

## Restart Recovery (Stranded-Order Sweeper & SSE Resubscribe)

Because ephemeral Redis instances (such as Render Key Value) can lose all keys and queued jobs on restart or maintenance:

- **Periodic & startup sweeper (`startDispatchSweeper` / `sweepStrandedOrders` in `src/modules/dispatch/service.js`):** Runs immediately when the dispatch worker starts and every `30s` thereafter.
  1. Finds pending offers whose `expires_at <= NOW()` (whose delayed BullMQ `expire-offer` job may have been lost), flips them to `expired`, releases the reserved `riders.load` exactly once, and re-enqueues dispatch.
  2. Finds `READY` orders with `rider_id IS NULL` and no live pending offer, and re-enqueues `dispatch-order` jobs for them.
- **No stale rider position backfill:** After a Redis wipe, riders are treated as offline until their next location ping rather than seeding potentially stale coordinates from PostgreSQL.
- **Shared SSE subscriber resubscribe (`src/modules/tracking/pubsub.js`):** All connected `/api/orders/:id/track` SSE streams share a single Redis subscriber connection (`createSharedSubscriberHub`). On Redis `ready` after a reconnect, it automatically resubscribes to every active `order:<id>:tracking` channel.
- **BullMQ job retention (`src/lib/queue.js`):** `dispatch-order` and `expire-offer` jobs set `removeOnComplete` and `removeOnFail` (`count: 100`, `age: 3600`) to bound Redis memory use.
- **Startup resilience (`src/server.js`):** Background tasks retry with capped exponential backoff (`retryInBackground`) instead of crashing the process on transient database or Redis errors.

## How Location Writes Scale

- `POST /api/riders/:id/location` performs **zero Postgres writes per ping** (read-only ownership and active-order lookups only).
- Each ping writes `GEOADD riders:geo`, `ZADD riders:last_seen`, and `PUBLISH order:<id>:tracking` (only for active orders) in **one Redis pipeline**.
- Riders silent for more than `60_000 ms` are excluded immediately in `findOnlineRidersPage` via `ZMSCORE`, even before the periodic sweeper (`startOfflineRiderSweeper`, every `30s`) removes them from both `riders:geo` and `riders:last_seen`.
- Rate limiting (`src/lib/rateLimit.js`) uses one Redis `INCR` per authenticated request in steady state (sending `PEXPIRE` only when `count === 1`), keyed by JWT `sub` (`600/min` default).

## Idempotency (`POST /api/orders`)

- `Idempotency-Key` header is required (`400` if missing).
- A SHA-256 `request_hash` is computed over the validated `{ restaurant_id, items, delivery }` payload.
- Inside the same transaction as order creation, `INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES (...) ON CONFLICT (customer_id, key) DO NOTHING RETURNING id` runs first.
- Under Postgres `READ COMMITTED`, concurrent duplicates block until the winner commits or rolls back:
  - Same `request_hash` → returns stored `response_status` and `response_body`.
  - Different `request_hash` → returns `422 IDEMPOTENCY_KEY_REUSED`.

## Payment Webhook Verification (`POST /api/payments/webhook`)

- `express.raw({ type: '*/*', limit: '1mb' })` is mounted on `/api/payments/webhook` **before** `express.json()` so HMAC verification runs on exact raw wire bytes.
- Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` is checked using `crypto.timingSafeEqual` with a `±5 minute` (`300s`) timestamp window.
- Inside one transaction:
  1. Insert `webhook_events (event_id, ...)` with `ON CONFLICT (event_id) DO NOTHING` (`409 DUPLICATE_WEBHOOK` on replay/race).
  2. Verify order exists (`404`) and `amount === order.total` (`422`, rolling back the event row).
  3. Update **only** `payment_status = 'paid'` (never `orders.status`, so a `CANCELLED` order is not revived).
  4. Insert an `order_events` row (`PAYMENT_PAID` or `PAYMENT_RECEIVED_ON_CANCELLED`).

## ETA Formula (`src/modules/tracking/eta.js`)

- Constants (configurable via env): `ETA_ROAD_FACTOR = 1.3`, `ETA_SPEED_KMH = 20`.
- Leg travel time: `(haversineKm(from, to) * roadFactor / speedKmh) * 60`.
- **No rider / no location:** `{ eta_minutes: null, estimated_at: null, basis: "no_rider_assigned" }`.
- **Before pickup (`PLACED`, `ACCEPTED`, `READY`):** `max(foodReadyAt, now + riderToRestaurantMin)` + `restaurantToCustomerMin` (default prep minutes: `PLACED: 15`, `ACCEPTED: 10`, `READY: 0`).
- **After pickup (`PICKED_UP`):** `riderToCustomerMin` only.
- **Terminal states:** `DELIVERED` → `eta_minutes: 0` (`basis: "delivered"`); `CANCELLED` → `eta_minutes: null` (`basis: "cancelled"`).

## Trade-offs & What I Would Do Next

### Trade-offs Made
- **Inline worker option (`RUN_WORKER_INLINE=true`):** Simplifies free single-service hosting (Render) without paying for a separate worker dyno, at the cost of sharing CPU/memory with the HTTP server.
- **Fixed-window rate limiting (`INCR` + `PEXPIRE` on `count === 1`):** Halves Redis commands compared to pipelining `PEXPIRE` every request, with a minor risk of an un-expired key if the process crashes between the two commands (a sliding-window Lua script avoids this if needed).
- **Read-only Postgres lookup on GPS pings:** Zero Postgres writes per ping, though each ping still reads rider ownership and active orders from Postgres.
- **Deterministic ETA heuristic:** Simple haversine × `1.3` at `20 km/h` — no live traffic or road-network routing.
- **Support LLM fallback:** Uses built-in `fetch` with a template fallback when `LLM_API_KEY` is unset or times out; avoids extra SDK bloat.

### What I Would Do Next
- Cache rider owner + active order IDs in Redis to eliminate the read-only Postgres queries on 5-second location pings.
- Use a dedicated background worker service in production (with `RUN_WORKER_INLINE=false`) and separate read/write connection pools or PgBouncer at higher scale.
- Replace fixed-window `INCR` + conditional `PEXPIRE` with an atomic Lua script or Redis `PEXPIRE NX` pipeline if strict zero-orphan guarantees are needed.
- Store real food-ready preparation estimates per restaurant/item instead of fixed `15`/`10`/`0` defaults.
- Rotate any credentials used during development/testing (especially if any key was temporarily pasted into `.env.example`) and verify `LLM_API_KEY` is configured on Render.
- Run `scripts/live-extra-check.js` and `scripts/live-restart-check.js` against the live Render deployment to verify per-user `429`, 65s offline cutoff, and Redis restart recovery end to end.
