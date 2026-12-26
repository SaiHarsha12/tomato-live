const Redis = require('ioredis');

/**
 * Create an ioredis client.
 * Note: BullMQ workers require `maxRetriesPerRequest: null` on their connection,
 * and Redis pub/sub requires a dedicated subscriber connection separate from commands.
 */
function createRedisClient(redisUrl, { forBullMQ = false } = {}) {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: forBullMQ ? null : 2,
    enableReadyCheck: true,
    // Connect explicitly on startup so health checks and tests control connection timing.
    lazyConnect: true,
    // Exponential backoff capped at 10s so transient Redis outages never crash the process.
    retryStrategy(times) {
      return Math.min(times * 250, 10_000);
    },
  });

  client.on('error', (err) => {
    console.error(JSON.stringify({ level: 'error', component: 'redis', message: err.message }));
  });

  return client;
}

async function pingRedis(client) {
  const reply = await client.ping();
  if (reply !== 'PONG') {
    throw new Error(`Unexpected Redis PING reply: ${reply}`);
  }
}

module.exports = { createRedisClient, pingRedis };
