# Tomato Live

Order dispatch and live tracking backend built with Node.js, Express, PostgreSQL, Redis, BullMQ, and Server-Sent Events (SSE).

**Live deployment:** https://tomato-live-63vs.onrender.com (Swagger UI: https://tomato-live-63vs.onrender.com/docs, Health: https://tomato-live-63vs.onrender.com/health)

See [ARCHITECTURE.md](ARCHITECTURE.md) for system diagrams, data model constraints, concurrency/lock design, idempotency, webhook verification, ETA formula, restart recovery, and trade-offs. See [DEPLOYMENT.md](DEPLOYMENT.md) for Render + Neon + Redis deployment instructions.

## Setup

1. Copy [.env.example](.env.example) to `.env` and fill in your values (never commit `.env`):
   ```powershell
   copy .env.example .env
   ```
2. Start local PostgreSQL and Redis (note: `docker-compose.yml` maps Postgres to `5433` and Redis to `6380` to avoid port conflicts):
   ```powershell
   docker compose up -d
   ```
3. Install dependencies, run migrations, and start the app:
   ```powershell
   npm install
   npm run migrate
   npm run dev      # API server (set RUN_WORKER_INLINE=true to run dispatch in-process)
   npm run worker   # Standalone BullMQ dispatch worker (if RUN_WORKER_INLINE=false)
   ```

Run tests:
```powershell
npm test
```

Run scripts:
```powershell
node scripts/live-check.js https://tomato-live-63vs.onrender.com
node scripts/live-extra-check.js https://tomato-live-63vs.onrender.com
node scripts/live-restart-check.js https://tomato-live-63vs.onrender.com
$env:PAYMENT_WEBHOOK_SECRET="whsec_aiopen_r2_test"
node scripts/simulate.js https://tomato-live-63vs.onrender.com --burst
```

Operational endpoints:
- `GET /health` — PostgreSQL and Redis connectivity check.
- `GET /docs` — Swagger UI (`GET /docs.json` for raw OpenAPI 3.0 spec).

## Environment Variables

All variables are validated at startup in `src/config/env.js` and documented in [.env.example](.env.example):
- **Required:** `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (min 32 chars), `PAYMENT_WEBHOOK_SECRET` (min 16 chars; `whsec_aiopen_r2_test` for eval).
- **Common optional:** `PORT` (`3000`), `NODE_ENV`, `LOG_LEVEL`, `JWT_EXPIRES_IN` (`1d`), `RUN_WORKER_INLINE` (`false`), `ENABLE_EVAL` (`false`), `DISPATCH_QUEUE_NAME` (`order-dispatch`), `DISPATCH_OFFER_TTL_SECONDS` (`30`), `ETA_ROAD_FACTOR` (`1.3`), `ETA_SPEED_KMH` (`20`), `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME`, `LLM_API_KEY` / `LLM_API_URL` / `LLM_MODEL` / `LLM_TIMEOUT_MS`, `RATE_LIMIT_WINDOW_MS` (`60000`), `RATE_LIMIT_MAX` (`600`), `RATE_LIMIT_IP_MAX` (`2000`).

## Getting Test Logins / Tokens

### Option 1: Register & Login (public roles: `customer`, `restaurant`, `rider`)
```powershell
# Register (cannot create admin; admin is seeded from ADMIN_EMAIL / ADMIN_PASSWORD)
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/auth/register" `
  -ContentType "application/json" `
  -Body '{"email":"cust@example.com","password":"password123","name":"Alice","role":"customer"}'

# Login -> returns {"token":"...","user":{"id":"...","role":"customer"}}
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/auth/login" `
  -ContentType "application/json" `
  -Body '{"email":"cust@example.com","password":"password123"}'
```

### Option 2: Bulk eval actors (requires `ENABLE_EVAL=true`)
Returns usable JWTs for riders, restaurants, and customers placed within ~2 km of `near`:
```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/eval/actors" `
  -ContentType "application/json" `
  -Body '{"riders":2,"restaurants":1,"customers":2,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

## Live Tracking SSE (`GET /api/orders/:id/track`)

- **Auth:** Bearer JWT for the owning customer or admin (`401` / `403`).
- **Channel:** Redis pub/sub `order:<orderId>:tracking` via a shared single-connection subscriber hub (`src/modules/tracking/pubsub.js`) that cleans up listeners on disconnect and automatically resubscribes after Redis reconnect.
- **Heartbeat:** `: heartbeat\n\n` every `25s`.

| Event | When sent | Payload |
| :--- | :--- | :--- |
| `snapshot` | Immediately on connect | `{ order_id, status, payment_status, rider_id, restaurant, delivery, rider_location, eta }` |
| `status` | On status transition | `{ order_id, status, from_status, rider_id, ts }` |
| `rider_location` | On assigned rider GPS ping | `{ order_id, rider_id, lat, lng, ts }` |
| `eta` | After each `status` or `rider_location` event | `{ order_id, eta_minutes, estimated_at, basis }` |

## Feature Status

> Note: `docs/BRIEF.md` is not present in this repository, so exact brief labels for G1/G2 and bonuses could not be verified directly against it.

| ID | Area | Status | Notes |
| :--- | :--- | :---: | :--- |
| **M1** | Auth, roles, validation, single error format | **done** | `POST /api/auth/register`, `POST /api/auth/login`, role/ownership middleware, `zod`, `{"error":{"code","message","details":[]}}`. |
| **M2** | Legal state transitions, idempotent order creation | **done** | `POST /api/orders` (`Idempotency-Key`, 20 parallel tested), `GET /api/orders/:id`, `POST /api/orders/:id/status` conditional updates. |
| **M3** | Efficient location store, 60s offline cutoff | **done** | `POST /api/riders/:id/location` Redis pipeline (`GEOADD` + `ZADD` + `PUBLISH`), 0 Postgres writes/ping, 60s cutoff & sweeper. |
| **M4** | Nearest-rider offers, 30s expiry, no double assignment, capacity | **done** | BullMQ worker (`workerRunner.js`), adaptive `COUNT 20→100→500` widening, `orders→riders→offers` lock order, `GET /api/riders/:id/offers`, `POST .../accept`, stranded-order sweeper. |
| **M5** | Live tracking SSE with updating ETA | **done** | `GET /api/orders/:id/track`, Redis pub/sub, snapshot + updates + heartbeats, haversine × `1.3` at `20 km/h`. Verified live on Render (`etas=65->23`). |
| **M6** | Signed webhook, replay safe, accept only after paid | **done** | Raw-byte HMAC-SHA256 `X-Signature`, `timingSafeEqual`, ±5 min window, unique `event_id`, amount check, cancelled order never revived. |
| **M7** | Grounded AI support & delay classification | **done** | Scoped tools (`get_order`, `get_order_events`, `get_delivery_eta`), deterministic 6-reason classifier, ops log, admin counts endpoint, and fallback template are **done**. Verified locally against live Google Gemini (`gemini-3.5-flash-lite`) returning `source: "llm"` with all 3 tools called; Render env vars are **unverified** unless set on Render. |
| **G1** | *(Exact label unverified — `docs/BRIEF.md` missing)* | **unverified** | Cannot verify without `docs/BRIEF.md`. |
| **G2** | *(Exact label unverified — `docs/BRIEF.md` missing)* | **unverified** | Cannot verify without `docs/BRIEF.md`. |
| **Bonus: Eval hook** | `POST /api/eval/actors` (`ENABLE_EVAL=true`) | **done** | Batched `UNNEST` inserts + single `GEOADD`, returns `404` when disabled. |
| **Bonus: Rate limiting** | Redis-backed rate limiter | **done** | Keyed by JWT `sub` (`600/min`), IP limit (`2000/min`) for unauthenticated, exempts `/health`, `/api/eval/actors`, `/api/payments/webhook`. Live `429` script (`scripts/live-extra-check.js`) added; live run against Render **unverified**. |
| **Bonus: Simulator & live checks** | `scripts/simulate.js`, `scripts/live-check.js`, `scripts/live-extra-check.js`, `scripts/live-restart-check.js` | **done** | `test` suite `50/50` pass (`0` fail, `0` skipped) with Docker Postgres + Redis. `live-extra-check.js` and `live-restart-check.js` not yet executed against Render in this repo. |
| **Bonus: Integration tests** | `test/dispatch.integration.test.js`, `test/rateLimit.integration.test.js` | **done** | Verified against live Postgres + Redis (dispatch races + 25-full-riders widening + real `429`). |
| **Bonus: OpenAPI docs** | Swagger UI at `/docs` | **done** | OpenAPI 3.0 spec in `src/docs/openapi.js` served at `/docs` and `/docs.json`. |

## AI Usage Log

*(Fill in your own details below.)*

- **Tools used:** <!-- e.g. Antigravity, ... -->
- **What AI helped with:** <!-- e.g. project skeleton, SQL schema, concurrency review, tests, docs -->
- **What I reviewed / changed / verified myself:** <!-- e.g. verified lock order, ran simulator, rotated secrets, deployed to Render -->
- **Key prompts / decisions:** <!-- add notes you want to discuss in interviews -->
