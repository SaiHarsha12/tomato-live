const { loadEnv } = require('./config/env');
const { createPool } = require('./db/pool');
const { createRedisClient } = require('./lib/redis');
const { createDispatchQueue } = require('./lib/queue');
const { startDispatchWorker } = require('./modules/dispatch/workerRunner');

/**
 * Standalone dispatch worker process (`npm run worker`).
 * All order dispatch and offer expiry runs in the BullMQ worker, never inside an HTTP request.
 */
async function startWorker() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const queueConnection = createRedisClient(env.REDIS_URL, { forBullMQ: true });

  await Promise.all([redis.connect(), queueConnection.connect()]);

  const dispatchQueue = createDispatchQueue({
    queueName: env.DISPATCH_QUEUE_NAME,
    connection: queueConnection,
  });

  const { stop } = startDispatchWorker({
    pool,
    redis,
    queueConnection,
    dispatchQueue,
    queueName: env.DISPATCH_QUEUE_NAME,
    offerTtlSeconds: env.DISPATCH_OFFER_TTL_SECONDS,
  });

  async function shutdown(signal) {
    console.log(
      JSON.stringify({
        level: 'info',
        component: 'dispatch-worker',
        message: `Received ${signal}`,
      }),
    );
    await stop();
    await Promise.allSettled([dispatchQueue.close(), queueConnection.quit(), redis.quit(), pool.end()]);
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startWorker().catch((err) => {
  console.error(JSON.stringify({ level: 'error', component: 'dispatch-worker', message: err.message }));
  process.exit(1);
});
