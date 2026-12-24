# Tomato Live

Order dispatch and live tracking backend built with Node.js, Express, PostgreSQL, Redis, BullMQ, and Server-Sent Events (SSE).

## Quick Start

```powershell
copy .env.example .env
docker compose up -d
npm install
npm run migrate
npm run dev      # API server
npm run worker   # BullMQ dispatch worker (separate process)
```

Run tests:

```powershell
npm test
```

Run the load simulator (requires `ENABLE_EVAL=true` and matching `PAYMENT_WEBHOOK_SECRET`):

```powershell
$env:PAYMENT_WEBHOOK_SECRET="your-webhook-secret"
node scripts/simulate.js http://localhost:3000           # 200 orders
node scripts/simulate.js http://localhost:3000 --burst   # 300 orders over 2 minutes
```

Operational endpoints:
- `GET /health` — PostgreSQL and Redis connectivity checks.
- `GET /docs` — Swagger UI (`GET /docs.json` for raw OpenAPI 3.0 spec).

## Environment Variables

| Variable | Required | Default | Purpose |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `PORT` | No | `3000` | HTTP port |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, or `error` |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (`postgres://` / `postgresql://`) |
| `REDIS_URL` | Yes | — | Redis connection string (`redis://` / `rediss://`) |
| `JWT_SECRET` | Yes | — | Signing secret (min 32 chars) |
| `JWT_EXPIRES_IN` | No | `1d` | JWT expiry duration |
| `PAYMENT_WEBHOOK_SECRET` | Yes | — | HMAC-SHA256 secret for `POST /api/payments/webhook` (min 16 chars) |
| `DISPATCH_QUEUE_NAME` | No | `order-dispatch` | BullMQ queue name |
| `DISPATCH_OFFER_TTL_SECONDS` | No | `30` | Offer expiry window |
| `ETA_ROAD_FACTOR` | No | `1.3` | Haversine-to-road multiplier |
| `ETA_SPEED_KMH` | No | `20` | Average delivery speed |
| `ENABLE_EVAL` | No | `false` | Enables `POST /api/eval/actors` only when `true` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | No | — | Optional idempotent admin seed on startup |
| `LLM_API_KEY` / `LLM_API_URL` / `LLM_MODEL` / `LLM_TIMEOUT_MS` | No | OpenAI default / `5000ms` | Support LLM config (falls back to templates when unset/failing) |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | No | `60000` / `2000` | Redis fixed-window limit per IP on `/api/*` |

## Architecture

```mermaid
flowchart LR
  Client["Clients (Customer / Restaurant / Rider / Admin)"] --> API["Express API (src/server.js)"]
  API --> PG["PostgreSQL (source of truth)"]
  API --> Redis["Redis (GEO, pub/sub, rate limit)"]
  API -->|"enqueue after commit"| Queue["BullMQ Queue"]
  Queue --> Worker["Dispatch Worker (src/worker.js)"]
  Worker --> PG
  Worker --> Redis
  Redis -->|"pub/sub order:<id>:tracking"| API
  API -->|"SSE"| Client
```

## Order State Machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED : restaurant (paid only)
  ACCEPTED --> READY : restaurant (enqueues dispatch)
  READY --> PICKED_UP : assigned rider
  PICKED_UP --> DELIVERED : assigned rider (releases slot)
  PLACED --> CANCELLED : customer / restaurant / admin
  ACCEPTED --> CANCELLED : restaurant / admin
  READY --> CANCELLED : admin
```

## Key Design Decisions

- **Single error format everywhere:** `{"error":{"code":"...","message":"...","details":[]}}`.
- **DB-enforced concurrency (no in-memory locks):**
  - Idempotent order creation via `UNIQUE (customer_id, key)` inserted inside the same transaction as the order.
  - Conditional state updates (`UPDATE orders SET status = ... WHERE id = ? AND status = ?`).
  - Rider capacity enforced with `UPDATE riders SET load = load + 1 WHERE id = ? AND load < capacity` + `CHECK (load >= 0 AND load <= capacity)`.
  - One pending offer per order enforced by partial unique index `idx_offers_one_pending_per_order`.
  - One global lock order (`orders` → `riders` → `offers`) across dispatch, accept, expiry, and cancel/deliver to prevent deadlocks.
- **No Postgres write per GPS ping:** `POST /api/riders/:id/location` writes `GEOADD`, `ZADD` (last-seen), and `PUBLISH` in one Redis pipeline; a sweeper removes riders silent > 60s.
- **Dispatch runs only in the worker:** HTTP handlers enqueue jobs after `COMMIT`; never inside request handlers.
- **Raw-byte webhook verification:** `express.raw()` runs on `/api/payments/webhook` before `express.json()`, verifying HMAC-SHA256 with `crypto.timingSafeEqual` and a 5-minute timestamp window.
- **Server-scoped support tools:** LLM tools (`get_order`, `get_order_events`, `get_delivery_eta`) bind `req.user` on the server; delay reasons are classified deterministically in code with template fallback on LLM error/timeout.
- **Redis rate limiting:** Fixed-window counter on `/api/*` (`2000 req / 60s` per IP by default so the 100-rider simulator and 5s pings are not blocked), returning `429 RATE_LIMITED` in standard error format.

## Live Tracking SSE (`GET /api/orders/:id/track`)

- **Auth:** Bearer JWT for the owning customer or admin (`401` / `403`).
- **Transport:** `text/event-stream`, fed by Redis pub/sub channel `order:<orderId>:tracking` with a dedicated subscriber cleaned up on disconnect.
- **Heartbeat:** `: heartbeat\n\n` every 25 seconds.

| Event | When sent | Payload |
| :--- | :--- | :--- |
| `snapshot` | Immediately on connect | `{ order_id, status, payment_status, rider_id, restaurant, delivery, rider_location, eta }` |
| `status` | On status transition | `{ order_id, status, from_status, rider_id, ts }` |
| `rider_location` | On assigned rider ping | `{ order_id, rider_id, lat, lng, ts }` |
| `eta` | After each `status` or `rider_location` event | `{ order_id, eta_minutes, estimated_at, basis }` |

### ETA Formula

Configured via `ETA_ROAD_FACTOR` (default `1.3`) and `ETA_SPEED_KMH` (default `20`):
- No rider / no location → `{ eta_minutes: null, estimated_at: null, basis: "no_rider_assigned" }`.
- Before pickup → `max(foodReadyAt, riderArrivalAt)` + travel from restaurant to customer.
- After pickup (`PICKED_UP`) → travel from rider to customer only.
- Terminal states → `DELIVERED` (`0`, `"delivered"`), `CANCELLED` (`null`, `"cancelled"`).
