const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/lib/auth');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function makeCounterRedis() {
  const counts = new Map();
  return {
    pipeline() {
      const ops = [];
      let lastVal = 0;
      const pipe = {
        incr(key) {
          ops.push(() => {
            lastVal = (counts.get(key) || 0) + 1;
            counts.set(key, lastVal);
            return [null, lastVal];
          });
          return pipe;
        },
        pexpire() {
          ops.push(() => [null, 1]);
          return pipe;
        },
        async exec() {
          return ops.map((fn) => fn());
        },
      };
      return pipe;
    },
  };
}

test('authenticated requests are keyed by JWT sub; separate users have independent buckets', async () => {
  const redis = makeCounterRedis();
  const app = createApp({
    redis,
    jwtSecret: JWT_SECRET,
    rateLimitConfig: { windowMs: 60_000, max: 2, ipMax: 10 },
  });

  const userAToken = signToken({ id: 'user-a', role: 'customer' }, JWT_SECRET);
  const userBToken = signToken({ id: 'user-b', role: 'customer' }, JWT_SECRET);

  // User A uses both requests in its bucket
  for (let i = 0; i < 2; i += 1) {
    const res = await request(app)
      .get('/api/does-not-exist')
      .set('Authorization', `Bearer ${userAToken}`);
    assert.equal(res.status, 404);
    assert.equal(res.headers['x-ratelimit-limit'], '2');
  }

  // User A is now rate-limited
  const limitedA = await request(app)
    .get('/api/does-not-exist')
    .set('Authorization', `Bearer ${userAToken}`);
  assert.equal(limitedA.status, 429);
  assert.equal(limitedA.body.error.code, 'RATE_LIMITED');
  assert.equal(limitedA.body.error.details[0].scope, 'user');
  assert.equal(limitedA.headers['retry-after'], '60');

  // User B is unaffected
  const okB = await request(app)
    .get('/api/does-not-exist')
    .set('Authorization', `Bearer ${userBToken}`);
  assert.equal(okB.status, 404);
});

test('unauthenticated requests use the higher IP bucket and exempt paths bypass rate limiting', async () => {
  const redis = makeCounterRedis();
  const app = createApp({
    redis,
    jwtSecret: JWT_SECRET,
    enableEval: false,
    rateLimitConfig: { windowMs: 60_000, max: 1, ipMax: 2 },
  });

  // Unauthenticated IP bucket allows 2, blocks 3rd
  assert.equal((await request(app).get('/api/does-not-exist')).status, 404);
  assert.equal((await request(app).get('/api/does-not-exist')).status, 404);
  const limitedIp = await request(app).get('/api/does-not-exist');
  assert.equal(limitedIp.status, 429);
  assert.equal(limitedIp.body.error.details[0].scope, 'ip');

  // Exempt routes still bypass even after IP bucket is exhausted
  assert.equal((await request(app).get('/health')).status, 200);
  assert.equal((await request(app).post('/api/eval/actors').send({})).status, 404);
  assert.equal((await request(app).post('/api/payments/webhook').send('{}')).status, 401);
});

test('rate limiter fails open when Redis throws an error', async () => {
  const brokenRedis = {
    pipeline() {
      return {
        incr() { return this; },
        pexpire() { return this; },
        async exec() { throw new Error('redis down'); },
      };
    },
  };

  const app = createApp({
    redis: brokenRedis,
    jwtSecret: JWT_SECRET,
    rateLimitConfig: { windowMs: 60_000, max: 1, ipMax: 1 },
  });

  const res = await request(app).get('/api/does-not-exist');
  assert.equal(res.status, 404);
});
