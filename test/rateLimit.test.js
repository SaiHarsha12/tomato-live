const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');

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

test('rate limiter allows requests under limit and returns 429 in standard error format when exceeded', async () => {
  const redis = makeCounterRedis();
  const app = createApp({
    redis,
    rateLimitConfig: { windowMs: 60_000, max: 3 },
  });

  for (let i = 0; i < 3; i += 1) {
    const res = await request(app).get('/api/does-not-exist');
    // Under limit: reaches 404 handler, not rate limiter
    assert.equal(res.status, 404);
    assert.equal(res.headers['x-ratelimit-limit'], '3');
  }

  const limited = await request(app).get('/api/does-not-exist');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
  assert.ok(Array.isArray(limited.body.error.details));
  assert.equal(limited.headers['retry-after'], '60');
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
    rateLimitConfig: { windowMs: 60_000, max: 1 },
  });

  const res = await request(app).get('/api/does-not-exist');
  assert.equal(res.status, 404);
});
