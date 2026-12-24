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
