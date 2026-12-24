const test = require('node:test');
const assert = require('node:assert/strict');
const { loadEnv } = require('../src/config/env');

const validEnv = {
  NODE_ENV: 'test',
  PORT: '4000',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: '12345678901234567890123456789012',
  JWT_EXPIRES_IN: '1d',
  PAYMENT_WEBHOOK_SECRET: 'webhook-secret-1234567890',
  DISPATCH_QUEUE_NAME: 'order-dispatch',
  DISPATCH_OFFER_TTL_SECONDS: '30',
};

test('loadEnv parses valid configuration', () => {
  const env = loadEnv(validEnv);
  assert.equal(env.PORT, 4000);
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.DISPATCH_OFFER_TTL_SECONDS, 30);
  assert.equal(Object.isFrozen(env), true);
});

test('loadEnv fails when JWT_SECRET is too short', () => {
  assert.throws(
    () => loadEnv({ ...validEnv, JWT_SECRET: 'too-short' }),
    /JWT_SECRET/,
  );
});

test('loadEnv fails when DATABASE_URL is not postgres', () => {
  assert.throws(
    () => loadEnv({ ...validEnv, DATABASE_URL: 'http://example.com' }),
    /DATABASE_URL/,
  );
});

test('loadEnv fails when REDIS_URL is missing', () => {
  const copy = { ...validEnv };
  delete copy.REDIS_URL;
  assert.throws(() => loadEnv(copy), /REDIS_URL/);
});
