const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { verifyToken } = require('../src/lib/auth');
const { RIDERS_GEO_KEY } = require('../src/modules/eval/router');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function makeEvalMocks() {
  const queries = [];
  const geoCalls = [];

  const query = async (sql, params = []) => {
    queries.push({ sql, params });

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO users') && sql.includes("'rider'")) {
      const [emails] = params;
      return { rows: emails.map(() => ({ id: crypto.randomUUID(), role: 'rider' })) };
    }
    if (sql.includes('INSERT INTO riders')) {
      const [userIds, capacities, lats, lngs] = params;
      return {
        rows: userIds.map((user_id, i) => ({
          id: crypto.randomUUID(),
          user_id,
          capacity: capacities[i],
          lat: lats[i],
          lng: lngs[i],
        })),
      };
    }
    if (sql.includes('INSERT INTO users') && sql.includes("'restaurant'")) {
      const [emails] = params;
      return { rows: emails.map(() => ({ id: crypto.randomUUID(), role: 'restaurant' })) };
    }
    if (sql.includes('INSERT INTO restaurants')) {
      const [ownerIds] = params;
      return {
        rows: ownerIds.map((owner_id) => ({ id: crypto.randomUUID(), owner_id })),
      };
    }
    if (sql.includes('INSERT INTO users') && sql.includes("'customer'")) {
      const [emails] = params;
      return { rows: emails.map(() => ({ id: crypto.randomUUID(), role: 'customer' })) };
    }

    throw new Error(`Unexpected query: ${sql}`);
  };

  const pool = {
    query,
    connect: async () => ({ query, release: () => {} }),
  };

  const redis = {
    geoadd: async (key, ...args) => {
      geoCalls.push({ key, args });
      return args.length / 3;
    },
  };

  return { pool, redis, queries, geoCalls };
}

test('POST /api/eval/actors returns 404 when ENABLE_EVAL is false', async () => {
  const { pool, redis } = makeEvalMocks();
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET, enableEval: false });

  const res = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } });

  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'NOT_FOUND');
  assert.ok(Array.isArray(res.body.error.details));
});

test('POST /api/eval/actors rejects bad input with 400', async () => {
  const { pool, redis } = makeEvalMocks();
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET, enableEval: true });

  const res = await request(app)
    .post('/api/eval/actors')
    .send({ riders: -1, near: { lat: 999, lng: 77.5946 } });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'VALIDATION_ERROR');
});

test('POST /api/eval/actors creates 100 riders in one batched insert and marks them online in Redis', async () => {
  const { pool, redis, queries, geoCalls } = makeEvalMocks();
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET, enableEval: true });
  const near = { lat: 12.9716, lng: 77.5946 };

  const res = await request(app).post('/api/eval/actors').send({
    riders: 100,
    restaurants: 5,
    customers: 10,
    near,
  });

  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(res.body).sort(), ['customers', 'restaurants', 'riders']);
  assert.equal(res.body.riders.length, 100);
  assert.equal(res.body.restaurants.length, 5);
  assert.equal(res.body.customers.length, 10);

  // Verify default rider_capacity = 2 and matching JWT roles
  for (const rider of res.body.riders) {
    assert.deepEqual(Object.keys(rider).sort(), ['capacity', 'id', 'token']);
    assert.equal(rider.capacity, 2);
    assert.equal(verifyToken(rider.token, JWT_SECRET).role, 'rider');
  }
  for (const restaurant of res.body.restaurants) {
    assert.deepEqual(Object.keys(restaurant).sort(), ['id', 'token']);
    assert.equal(verifyToken(restaurant.token, JWT_SECRET).role, 'restaurant');
  }
  for (const customer of res.body.customers) {
    assert.deepEqual(Object.keys(customer).sort(), ['id', 'token']);
    assert.equal(verifyToken(customer.token, JWT_SECRET).role, 'customer');
  }

  // Verify single batched INSERT INTO riders and single batched Redis GEOADD
  const riderInserts = queries.filter((q) => q.sql.includes('INSERT INTO riders'));
  assert.equal(riderInserts.length, 1);

  assert.equal(geoCalls.length, 1);
  assert.equal(geoCalls[0].key, RIDERS_GEO_KEY);
  assert.equal(geoCalls[0].args.length, 100 * 3);

  // Every rider placed within ~2 km of near
  for (let i = 0; i < geoCalls[0].args.length; i += 3) {
    const lng = geoCalls[0].args[i];
    const lat = geoCalls[0].args[i + 1];
    assert.ok(haversineKm(near.lat, near.lng, lat, lng) <= 2.05);
  }
});
