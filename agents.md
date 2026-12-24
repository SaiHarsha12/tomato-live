You are helping me build "Tomato Live", an order dispatch and live tracking backend. Read docs/BRIEF.md first. It is the source of truth; if anything here conflicts with it, stop and tell me.

Stack: Node.js, Express, PostgreSQL (source of truth), Redis (GEO, pub/sub), BullMQ (dispatch queue), SSE for tracking, JWT, zod for validation, Swagger UI at /docs. One deployable with modules: auth, eval, orders, payments, riders, dispatch, tracking, support.

Rules:
- Keep the routes, field names and response shapes in the brief exactly.
- One error format everywhere: {"error":{"code":"...","message":"...","details":[]}}.
- Concurrency safety must come from database transactions, conditional updates and constraints, never from in-memory locks or check-then-write code.
- Dispatch runs only in the queue worker, never inside an HTTP request.
- Secrets come from env vars. Keep .env.example current. Never commit secrets.
- Before coding, show a short plan and wait for my approval. Change only what the task needs.
- I must explain every line in an interview: prefer simple code, comment the reason for non-obvious decisions, add no unnecessary libraries or abstractions.
- Finish each task by running tests, listing changed files and stating what you did not verify. Never say something works unless you ran it.