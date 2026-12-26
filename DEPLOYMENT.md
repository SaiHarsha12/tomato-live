# Deployment Guide — Tomato Live

Recommended free-tier stack: **Render Web Service** (Node) + **Neon PostgreSQL** + **Redis Cloud Free (30 MB)**.

## 1. Prepare Database & Redis

1. **Neon PostgreSQL:** Create a project and copy the `postgresql://...?sslmode=require` connection string.
2. **Redis Cloud (Free 30 MB):** Create a database and copy the `redis://default:<password>@<host>:<port>` connection string (no monthly command cap for BullMQ polling, unlike Upstash's 500k/month free tier).
3. Run migrations once against Neon:
   ```powershell
   $env:DATABASE_URL="postgresql://...neon-url..."
   $env:REDIS_URL="redis://...redis-cloud-url..."
   $env:JWT_SECRET="temp-32-plus-char-secret-for-migrate-only"
   $env:PAYMENT_WEBHOOK_SECRET="whsec_aiopen_r2_test"
   npm run migrate
   ```

## 2. Deploy API on Render

- Push the repo to GitHub (`.env` is gitignored — never commit secrets).
- Render Dashboard → **New → Web Service** → connect your repo.
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`

## 3. Exact Environment Variables

| Variable | Value / Example | Required |
| :--- | :--- | :---: |
| `NODE_ENV` | `production` | Yes |
| `DATABASE_URL` | Neon `postgresql://...?sslmode=require` | Yes |
| `REDIS_URL` | Redis Cloud `redis://default:<pass>@<host>:<port>` | Yes |
| `JWT_SECRET` | Random 32+ char string (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) | Yes |
| `JWT_EXPIRES_IN` | `1d` | No |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` *(for eval environment)* | Yes |
| `RUN_WORKER_INLINE` | `true` *(runs BullMQ worker inside the single free web service; set `false` if running a separate `npm run worker` service)* | Yes |
| `ENABLE_EVAL` | `true` *(enables `POST /api/eval/actors` for evaluation; set `false` otherwise)* | Yes (eval) |
| `DISPATCH_QUEUE_NAME` | `order-dispatch` | No |
| `DISPATCH_OFFER_TTL_SECONDS` | `30` | No |
| `ETA_ROAD_FACTOR` | `1.3` | No |
| `ETA_SPEED_KMH` | `20` | No |
| `ADMIN_EMAIL` | `admin@tomato.local` | Optional |
| `ADMIN_PASSWORD` | Strong 8+ char password | Optional |
| `ADMIN_NAME` | `Tomato Admin` | Optional |
| `LLM_API_KEY` | Provider key *(leave blank to use deterministic template fallback)* | Optional |
| `LLM_API_URL` | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` | Optional |
| `LLM_MODEL` | `gemini-3.5-flash-lite` | Optional |
| `LLM_TIMEOUT_MS` | `15000` | Optional |
| `RATE_LIMIT_WINDOW_MS` | `60000` | No |
| `RATE_LIMIT_MAX` | `2000` | No |

## 4. Verify Deployment

- `GET https://<your-app>.onrender.com/health` → `{"status":"ok","checks":{"postgres":"ok","redis":"ok"}}`
- `GET https://<your-app>.onrender.com/docs` → Swagger UI
