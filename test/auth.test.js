const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createApp } = require('../src/app');
const { hashPassword, signToken, verifyToken } = require('../src/lib/auth');
const {
  requireAuth,
  requireRole,
  assertOwnerOrAdmin,
  canAccessOrder,
  canAccessOffer,
} = require('../src/lib/middleware');
const { errorHandler } = require('../src/lib/errors');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function makeMockPool(users = new Map()) {
  const query = async (sql, params = []) => {
    if (sql.includes('INSERT INTO users') && !sql.includes('UNNEST')) {
      const [email, password_hash, name, role] = params;
      if (users.has(email)) {
        const err = new Error('duplicate key');
        err.code = '23505';
        throw err;
      }
      const user = { id: crypto.randomUUID(), email, password_hash, name, role };
      users.set(email, user);
      return { rows: [{ id: user.id, role: user.role }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO riders') && !sql.includes('UNNEST')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT id, role, password_hash')) {
      const [email] = params;
      const user = users.get(email);
      return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected query in mock pool: ${sql}`);
  };

  return {
    query,
    connect: async () => ({
      query,
      release: () => {},
    }),
  };
}

test('POST /api/auth/register creates a customer and returns exact response shape', async () => {
  const app = createApp({ pool: makeMockPool(), jwtSecret: JWT_SECRET });
  const res = await request(app).post('/api/auth/register').send({
    email: 'cust@example.com',
    password: 'password123',
    name: 'Alice',
    role: 'customer',
  });

  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(res.body).sort(), ['token', 'user']);
  assert.deepEqual(Object.keys(res.body.user).sort(), ['id', 'role']);
  assert.equal(res.body.user.role, 'customer');

  const decoded = verifyToken(res.body.token, JWT_SECRET);
  assert.equal(decoded.sub, res.body.user.id);
  assert.equal(decoded.role, 'customer');
});

test('POST /api/auth/register forbids creating an admin role', async () => {
  const app = createApp({ pool: makeMockPool(), jwtSecret: JWT_SECRET });
  const res = await request(app).post('/api/auth/register').send({
    email: 'evil@example.com',
    password: 'password123',
    name: 'Mallory',
    role: 'admin',
  });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'VALIDATION_ERROR');
});

test('POST /api/auth/login returns token for valid credentials and 401 for wrong password', async () => {
  const users = new Map();
  const password_hash = await hashPassword('secret123');
  users.set('bob@example.com', {
    id: crypto.randomUUID(),
    email: 'bob@example.com',
    password_hash,
    name: 'Bob',
    role: 'rider',
  });

  const app = createApp({ pool: makeMockPool(users), jwtSecret: JWT_SECRET });

  const ok = await request(app).post('/api/auth/login').send({
    email: 'bob@example.com',
    password: 'secret123',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'rider');
  assert.ok(ok.body.token);

  const bad = await request(app).post('/api/auth/login').send({
    email: 'bob@example.com',
    password: 'wrong-password',
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error.code, 'INVALID_CREDENTIALS');
});

test('requireAuth and requireRole reject missing token (401) and wrong role (403)', async () => {
  const testApp = express();
  testApp.get('/admin-only', requireAuth(JWT_SECRET), requireRole('admin'), (_req, res) => {
    res.json({ ok: true });
  });
  testApp.use(errorHandler);

  const missing = await request(testApp).get('/admin-only');
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, 'UNAUTHORIZED');

  const riderToken = signToken({ id: 'u1', role: 'rider' }, JWT_SECRET);
  const wrongRole = await request(testApp)
    .get('/admin-only')
    .set('Authorization', `Bearer ${riderToken}`);
  assert.equal(wrongRole.status, 403);
  assert.equal(wrongRole.body.error.code, 'FORBIDDEN');

  const adminToken = signToken({ id: 'a1', role: 'admin' }, JWT_SECRET);
  const allowed = await request(testApp)
    .get('/admin-only')
    .set('Authorization', `Bearer ${adminToken}`);
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body, { ok: true });
});

test('ownership checks restrict orders and offers to their owner or admin', () => {
  const order = { customer_id: 'c1', restaurant_owner_id: 'r1', rider_user_id: 'd1' };
  assert.equal(canAccessOrder({ id: 'c1', role: 'customer' }, order), true);
  assert.equal(canAccessOrder({ id: 'c2', role: 'customer' }, order), false);
  assert.equal(canAccessOrder({ id: 'd1', role: 'rider' }, order), true);
  assert.equal(canAccessOrder({ id: 'd2', role: 'rider' }, order), false);
  assert.equal(canAccessOrder({ id: 'a1', role: 'admin' }, order), true);

  const offer = { rider_user_id: 'd1' };
  assert.equal(canAccessOffer({ id: 'd1', role: 'rider' }, offer), true);
  assert.equal(canAccessOffer({ id: 'd2', role: 'rider' }, offer), false);
  assert.equal(canAccessOffer({ id: 'a1', role: 'admin' }, offer), true);

  assert.throws(
    () => assertOwnerOrAdmin({ id: 'c2', role: 'customer' }, 'c1', 'order'),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );
  assert.doesNotThrow(() => assertOwnerOrAdmin({ id: 'a1', role: 'admin' }, 'c1', 'order'));
});
