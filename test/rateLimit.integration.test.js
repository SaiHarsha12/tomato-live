const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createRedisClient, pingRedis } = require('../src/lib/redis');

const REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;

async function canConnectRedis() {
  if (!REDIS_URL) return false;
  const client = createRedisClient(REDIS_URL);
  try {
    await client.connect();
    await pingRedis(client);
    return true;
  } catch (_err) {
    return false;
  } finally {
    await client.quit().catch(() => {});
  }
}

test('rate limiter enforces real 429 against live Redis', async (t) => {
  const available = await canConnectRedis();
  if (!available) {
    t.skip('REDIS_URL not reachable (start Docker Compose to run real-Redis rate limit test)');
    return;
  }

  const redis = createRedisClient(REDIS_URL);
  await redis.connect();
  const keyPrefix = `rl-test-${Date.now()}:`;

  try {
    const app = createApp({
      redis,
      rateLimitConfig: { windowMs: 60_000, max: 3, keyPrefix },
    });

    for (let i = 1; i <= 3; i += 1) {
      const res = await request(app).get('/api/does-not-exist');
      assert.equal(res.status, 404);
      assert.equal(res.headers['x-ratelimit-limit'], '3');
      assert.equal(res.headers['x-ratelimit-remaining'], String(3 - i));
    }

    const limited = await request(app).get('/api/does-not-exist');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.ok(Array.isArray(limited.body.error.details));
    assert.equal(limited.headers['x-ratelimit-remaining'], '0');
    assert.ok(Number(limited.headers['retry-after']) >= 1);
  } finally {
    const keys = await redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  }
});
