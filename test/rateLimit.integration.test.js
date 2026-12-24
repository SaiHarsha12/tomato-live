const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createRedisClient, pingRedis } = require('../src/lib/redis');
const { signToken } = require('../src/lib/auth');

const REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;
const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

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

test('rate limiter enforces real 429 per JWT sub against live Redis and exempts webhook/eval/health', async (t) => {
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
      jwtSecret: JWT_SECRET,
      enableEval: false,
      rateLimitConfig: { windowMs: 60_000, max: 3, ipMax: 10, keyPrefix },
    });

    const user1Token = signToken({ id: 'live-user-1', role: 'customer' }, JWT_SECRET);
    const user2Token = signToken({ id: 'live-user-2', role: 'customer' }, JWT_SECRET);

    for (let i = 1; i <= 3; i += 1) {
      const res = await request(app)
        .get('/api/does-not-exist')
        .set('Authorization', `Bearer ${user1Token}`);
      assert.equal(res.status, 404);
      assert.equal(res.headers['x-ratelimit-limit'], '3');
      assert.equal(res.headers['x-ratelimit-remaining'], String(3 - i));
    }

    // 4th request for user1 hits real Redis 429
    const limited = await request(app)
      .get('/api/does-not-exist')
      .set('Authorization', `Bearer ${user1Token}`);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.equal(limited.body.error.details[0].scope, 'user');
    assert.equal(limited.headers['x-ratelimit-remaining'], '0');
    assert.ok(Number(limited.headers['retry-after']) >= 1);

    // Separate user2 still passes
    const user2Res = await request(app)
      .get('/api/does-not-exist')
      .set('Authorization', `Bearer ${user2Token}`);
    assert.equal(user2Res.status, 404);

    // Exempt paths bypass rate limiter even with user1's exhausted token
    assert.equal((await request(app).get('/health')).status, 200);
    assert.equal((await request(app).post('/api/eval/actors').send({})).status, 404);
    assert.equal((await request(app).post('/api/payments/webhook').send('{}')).status, 401);
  } finally {
    const keys = await redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  }
});
