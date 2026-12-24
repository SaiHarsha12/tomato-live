const { loadEnv } = require('./config/env');
const { createPool, pingDatabase } = require('./db/pool');
const { seedAdmin } = require('./db/seedAdmin');
const { createRedisClient, pingRedis } = require('./lib/redis');
const { createDispatchQueue } = require('./lib/queue');
const { startOfflineRiderSweeper } = require('./modules/riders/location');
const { startDispatchWorker } = require('./modules/dispatch/workerRunner');
const { createApp } = require('./app');

async function start() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const queueRedis = createRedisClient(env.REDIS_URL, { forBullMQ: true });

  await Promise.all([redis.connect(), queueRedis.connect()]);

  const dispatchQueue = createDispatchQueue({
    queueName: env.DISPATCH_QUEUE_NAME,
    connection: queueRedis,
  });

  // Seed admin idempotently if ADMIN_EMAIL and ADMIN_PASSWORD are provided.
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const seeded = await seedAdmin(pool, {
      email: env.ADMIN_EMAIL,
      password: env.ADMIN_PASSWORD,
      name: env.ADMIN_NAME,
    });
    if (seeded.seeded) {
      console.log(JSON.stringify({ level: 'info', message: 'Admin user seeded from env vars' }));
    }
  }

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

  // Optionally run the BullMQ dispatch worker inside this process on single-service free hosts.
  let inlineWorker = null;
  let inlineWorkerRedis = null;
  if (env.RUN_WORKER_INLINE) {
    // BullMQ workers use blocking commands and need a dedicated Redis connection separate from Queue.
    inlineWorkerRedis = createRedisClient(env.REDIS_URL, { forBullMQ: true });
    await inlineWorkerRedis.connect();
    inlineWorker = startDispatchWorker({
      pool,
      redis,
      queueConnection: inlineWorkerRedis,
      dispatchQueue,
      queueName: env.DISPATCH_QUEUE_NAME,
      offerTtlSeconds: env.DISPATCH_OFFER_TTL_SECONDS,
    });
  }

  const server = app.listen(env.PORT, () => {
    console.log(
      JSON.stringify({
        level: 'info',
        time: new Date().toISOString(),
        message: `Tomato Live API listening on port ${env.PORT}`,
        env: env.NODE_ENV,
        evalEnabled: env.ENABLE_EVAL,
        workerInline: env.RUN_WORKER_INLINE,
      }),
    );
  });

  async function shutdown(signal) {
    console.log(JSON.stringify({ level: 'info', message: `Received ${signal}, shutting down` }));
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
