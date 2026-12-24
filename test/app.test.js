const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { z } = require('zod');
const { createApp } = require('../src/app');
const { AppError, errorHandler } = require('../src/lib/errors');

test('GET /health returns 200 when postgres and redis are healthy', async () => {
  const app = createApp({
    checkPostgres: async () => {},
    checkRedis: async () => {},
  });

  const res = await request(app).get('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    status: 'ok',
    checks: { postgres: 'ok', redis: 'ok' },
  });
  assert.ok(res.headers['x-request-id']);
});

test('GET /health returns 503 with standard error shape when a dependency fails', async () => {
  const app = createApp({
    checkPostgres: async () => {
      throw new Error('connection refused');
    },
    checkRedis: async () => {},
  });

  const res = await request(app).get('/health');
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'SERVICE_UNAVAILABLE');
  assert.equal(res.body.error.details[0].service, 'postgres');
});

test('GET /docs.json serves the OpenAPI spec with auth and eval paths and /docs serves Swagger UI HTML', async () => {
  const app = createApp();

  const specRes = await request(app).get('/docs.json');
  assert.equal(specRes.status, 200);
  assert.equal(specRes.body.openapi, '3.0.3');
  assert.ok(specRes.body.paths['/health']);
  assert.ok(specRes.body.paths['/api/auth/register']);
  assert.ok(specRes.body.paths['/api/auth/login']);
  assert.ok(specRes.body.paths['/api/eval/actors']);

  const uiRes = await request(app).get('/docs/');
  assert.equal(uiRes.status, 200);
  assert.match(uiRes.headers['content-type'], /text\/html/);
});

test('unknown route returns 404 in standard error format', async () => {
  const app = createApp();
  const res = await request(app).get('/does-not-exist');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body.error.code, 'NOT_FOUND');
  assert.ok(Array.isArray(res.body.error.details));
});

test('invalid JSON body returns 400 in standard error format', async () => {
  const app = createApp();
  const res = await request(app)
    .post('/api/orders')
    .set('Content-Type', 'application/json')
    .send('{bad-json');

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'INVALID_JSON');
  assert.ok(Array.isArray(res.body.error.details));
});

test('errorHandler formats AppError and ZodError consistently', () => {
  const makeRes = () => {
    const out = { status: null, body: null };
    return {
      out,
      status(code) {
        out.status = code;
        return this;
      },
      json(payload) {
        out.body = payload;
        return this;
      },
    };
  };

  const appRes = makeRes();
  errorHandler(new AppError(409, 'CONFLICT', 'Already exists', [{ field: 'key' }]), {}, appRes, () => {});
  assert.equal(appRes.out.status, 409);
  assert.deepEqual(appRes.out.body, {
    error: { code: 'CONFLICT', message: 'Already exists', details: [{ field: 'key' }] },
  });

  const zodRes = makeRes();
  const parsed = z.object({ total: z.number().int() }).safeParse({ total: 'nope' });
  errorHandler(parsed.error, {}, zodRes, () => {});
  assert.equal(zodRes.out.status, 400);
  assert.equal(zodRes.out.body.error.code, 'VALIDATION_ERROR');
  assert.equal(zodRes.out.body.error.details[0].path, 'total');
});
