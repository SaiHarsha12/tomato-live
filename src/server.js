const { loadEnv } = require('./config/env');
const { createPool, pingDatabase } = require('./db/pool');
const { seedAdmin } = require('./db/seedAdmin');
const { createRedisClient, pingRedis } = require('./lib/redis');
const { createDispatchQueue } = require('./lib/queue');
const { startOfflineRiderSweeper } = require('./modules/riders/location');
const { startDispatchWorker } = require('./modules/dispatch/workerRunner');
const { createApp } = require('./app');

/**
 * Retry an async startup task with capped exponential backoff without crashing the API process.
 */
function retryInBackground(label, fn, { initialDelayMs = 1000, maxDelayMs = 30_000 } = {}) {
  let stopped = false;
  let attempt = 0;

  const run = async () => {
    if (stopped) return;
    attempt += 1;
    try {
      await fn();
    } catch (err) {
      const delay = Math.min(initialDelayMs * 2 ** (attempt - 1), maxDelayMs);
      console.error(
        JSON.stringify({
          level: 'error',
          component: label,
          attempt,
          retryInMs: delay,
          message: err.message,
        }),
      );
      if (!stopped) {
        const timer = setTimeout(run, delay);
        timer.unref();
      }
    }
  };

  run();
  return () => {
    stopped = true;
  };
}

async function start() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const queueRedis = createRedisClient(env.REDIS_URL, { forBullMQ: true });

  const dispatchQueue = createDispatchQueue({
    queueName: env.DISPATCH_QUEUE_NAME,
    connection: queueRedis,
  });

  const app = createApp({
    pool,
    redis,
    dispatchQueue,
    trackingConfig: {
      roadFactor: env.ETA_ROAD_FACTOR,
      speedKmh: env.ETA_SPEED_KMH,
    },
    rateLimitConfig: {
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      max: env.RATE_LIMIT_MAX,
      ipMax: env.RATE_LIMIT_IP_MAX,
    },
    llmConfig: {
      apiKey: env.LLM_API_KEY,
      apiUrl: env.LLM_API_URL,
      model: env.LLM_MODEL,
      timeoutMs: env.LLM_TIMEOUT_MS,
    },
    jwtSecret: env.JWT_SECRET,
    jwtExpiresIn: env.JWT_EXPIRES_IN,
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    enableEval: env.ENABLE_EVAL,
    checkPostgres: () => pingDatabase(pool),
    checkRedis: () => pingRedis(redis),
  });

  const stopSweeper = startOfflineRiderSweeper({ redis });

  // Bind HTTP port immediately so health checks respond even while dependencies reconnect.
  const server = app.listen(env.PORT, () => {
    console.log(
      JSON.stringify({
        level: 'info',
        time: new Date().toISOString(),
        message: `Tomato Live API listening on port ${env.PORT}`,
        port: env.PORT,
        env: env.NODE_ENV,
        ENABLE_EVAL: env.ENABLE_EVAL,
        RUN_WORKER_INLINE: env.RUN_WORKER_INLINE,
        webhookSecretSet: Boolean(env.PAYMENT_WEBHOOK_SECRET),
      }),
    );
  });

  // Connect Redis clients and seed admin in the background with backoff (never exit on failure).
  const stopRetries = [];
  stopRetries.push(retryInBackground('redis-api-connect', () => redis.connect()));
  stopRetries.push(retryInBackground('redis-queue-connect', () => queueRedis.connect()));

  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    stopRetries.push(
      retryInBackground('admin-seed', async () => {
        const seeded = await seedAdmin(pool, {
          email: env.ADMIN_EMAIL,
          password: env.ADMIN_PASSWORD,
          name: env.ADMIN_NAME,
        });
        if (seeded.seeded) {
          console.log(JSON.stringify({ level: 'info', message: 'Admin user seeded from env vars' }));
        }
      }),
    );
  }

  let inlineWorker = null;
  let inlineWorkerRedis = null;
  if (env.RUN_WORKER_INLINE) {
    inlineWorkerRedis = createRedisClient(env.REDIS_URL, { forBullMQ: true });
    stopRetries.push(
      retryInBackground('inline-worker-start', async () => {
        await inlineWorkerRedis.connect();
        inlineWorker = startDispatchWorker({
          pool,
          redis,
          queueConnection: inlineWorkerRedis,
          dispatchQueue,
          queueName: env.DISPATCH_QUEUE_NAME,
          offerTtlSeconds: env.DISPATCH_OFFER_TTL_SECONDS,
        });
      }),
    );
  }

  async function shutdown(signal) {
    console.log(JSON.stringify({ level: 'info', message: `Received ${signal}, shutting down` }));
    for (const stop of stopRetries) stop();
    stopSweeper();
    if (inlineWorker) {
      await inlineWorker.stop();
    }
    server.close(async () => {
      const cleanup = [dispatchQueue.close(), queueRedis.quit(), redis.quit(), pool.end()];
      if (inlineWorkerRedis) cleanup.push(inlineWorkerRedis.quit());
      await Promise.allSettled(cleanup);
      process.exit(0);
    });
    // Force exit if connections hang during shutdown (e.g. open SSE streams).
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  console.error(JSON.stringify({ level: 'error', message: err.message }));
  process.exit(1);
});
