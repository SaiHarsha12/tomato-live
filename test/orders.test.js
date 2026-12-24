const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/lib/auth');
const { ORDER_STATUSES, TRANSITION_TABLE, assertCanTransition } = require('../src/modules/orders/transitions');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function makeOrderDb() {
  const state = {
    restaurants: new Map(),
    riders: new Map(),
    orders: new Map(),
    orderEvents: [],
    offers: [],
    idempotencyKeys: new Map(), // `${customerId}:${key}` -> { id, request_hash, response_status, response_body }
    inFlightLocks: new Map(),
    enqueuedJobs: [],
    commitEvents: [],
  };

  const acquireLock = async (lockKey) => {
    while (state.inFlightLocks.has(lockKey)) {
      await state.inFlightLocks.get(lockKey);
    }
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    state.inFlightLocks.set(lockKey, promise);
    return () => {
      state.inFlightLocks.delete(lockKey);
      release();
    };
  };

  const makeClient = () => {
    let heldLockRelease = null;
    let pendingIdemKey = null;
    let txOrderSnapshot = null;
    let txPendingEvents = [];
    let txPendingLoadRelease = null;
    let txPendingOfferExpire = null;

    const query = async (sql, params = []) => {
      if (sql === 'BEGIN') {
        txPendingEvents = [];
        txPendingLoadRelease = null;
        txPendingOfferExpire = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'COMMIT') {
        state.orderEvents.push(...txPendingEvents);
        if (txPendingLoadRelease) {
          const rider = state.riders.get(txPendingLoadRelease);
          if (rider) rider.load = Math.max(rider.load - 1, 0);
        }
        if (txPendingOfferExpire) {
          for (const offer of state.offers) {
            if (offer.order_id === txPendingOfferExpire && offer.status === 'pending') {
              offer.status = 'expired';
            }
          }
        }
        state.commitEvents.push('COMMIT');
        if (heldLockRelease) {
          heldLockRelease();
          heldLockRelease = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        if (pendingIdemKey) {
          const rec = state.idempotencyKeys.get(pendingIdemKey);
          if (rec && rec.response_status == null) {
            state.idempotencyKeys.delete(pendingIdemKey);
          }
          pendingIdemKey = null;
        }
        if (txOrderSnapshot) {
          state.orders.set(txOrderSnapshot.id, txOrderSnapshot);
          txOrderSnapshot = null;
        }
        if (heldLockRelease) {
          heldLockRelease();
          heldLockRelease = null;
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('INSERT INTO idempotency_keys')) {
        const [customerId, key, requestHash] = params;
        const mapKey = `${customerId}:${key}`;
        if (state.idempotencyKeys.has(mapKey)) {
          // Wait for any in-flight winner like Postgres READ COMMITTED does.
          if (state.inFlightLocks.has(mapKey)) {
            await state.inFlightLocks.get(mapKey);
          }
          return state.idempotencyKeys.has(mapKey)
            ? { rows: [], rowCount: 0 }
            : query(sql, params);
        }
        heldLockRelease = await acquireLock(mapKey);
        pendingIdemKey = mapKey;
        const id = crypto.randomUUID();
        state.idempotencyKeys.set(mapKey, {
          id,
          request_hash: requestHash,
          response_status: null,
          response_body: null,
        });
        return { rows: [{ id }], rowCount: 1 };
      }

      if (sql.includes('FROM idempotency_keys')) {
        const [customerId, key] = params;
        const rec = state.idempotencyKeys.get(`${customerId}:${key}`);
        return { rows: rec ? [rec] : [], rowCount: rec ? 1 : 0 };
      }

      if (sql.includes('UPDATE idempotency_keys')) {
        const [responseStatus, responseBodyJson, id] = params;
        for (const rec of state.idempotencyKeys.values()) {
          if (rec.id === id) {
            rec.response_status = responseStatus;
            rec.response_body = JSON.parse(responseBodyJson);
            pendingIdemKey = null;
            return { rows: [], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('SELECT id FROM restaurants')) {
        const [id] = params;
        return state.restaurants.has(id)
          ? { rows: [{ id }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (sql.includes('INSERT INTO orders')) {
        const [customer_id, restaurant_id, total, itemsJson, delivery_lat, delivery_lng] = params;
        // Slight delay to force overlap between the 20 parallel requests
        await new Promise((r) => setTimeout(r, 15));
        const now = new Date().toISOString();
        const order = {
          id: crypto.randomUUID(),
          customer_id,
          restaurant_id,
          rider_id: null,
          status: 'PLACED',
          payment_status: 'pending',
          total,
          items: JSON.parse(itemsJson),
          delivery_lat,
          delivery_lng,
          created_at: now,
          updated_at: now,
        };
        state.orders.set(order.id, order);
        return { rows: [order], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO order_events')) {
        txPendingEvents.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM orders o')) {
        const [orderId] = params;
        const order = state.orders.get(orderId);
        if (!order) return { rows: [], rowCount: 0 };
        const rest = state.restaurants.get(order.restaurant_id);
        const rider = order.rider_id ? state.riders.get(order.rider_id) : null;
        return {
          rows: [
            {
              ...order,
              restaurant_owner_id: rest?.owner_id || null,
              rider_user_id: rider?.user_id || null,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('UPDATE orders')) {
        const [toStatus, orderId, fromStatus] = params;
        const order = state.orders.get(orderId);
        if (!order || order.status !== fromStatus) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("payment_status = 'paid'") && order.payment_status !== 'paid') {
          return { rows: [], rowCount: 0 };
        }
        txOrderSnapshot = { ...order };
        order.status = toStatus;
        order.updated_at = new Date().toISOString();
        return { rows: [{ ...order }], rowCount: 1 };
      }

      if (sql.includes('UPDATE riders')) {
        const [riderId] = params;
        txPendingLoadRelease = riderId;
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('UPDATE offers')) {
        const [orderId] = params;
        txPendingOfferExpire = orderId;
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query in mock order DB: ${sql}`);
    };

    return { query, release: () => {} };
  };

  const pool = {
    query: async (sql, params) => makeClient().query(sql, params),
    connect: async () => makeClient(),
  };

  const dispatchQueue = {
    add: async (name, data, opts) => {
      state.enqueuedJobs.push({
        name,
        data,
        opts,
        commitCountAtEnqueue: state.commitEvents.length,
      });
    },
  };

  return { state, pool, dispatchQueue };
}

test('POST /api/orders requires Idempotency-Key header', async () => {
  const { pool, dispatchQueue } = makeOrderDb();
  const app = createApp({ pool, dispatchQueue, jwtSecret: JWT_SECRET });
  const token = signToken({ id: crypto.randomUUID(), role: 'customer' }, JWT_SECRET);

  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({
      restaurant_id: crypto.randomUUID(),
      items: [{ name: 'Margherita', qty: 2, price: 250 }],
      delivery: { lat: 12.97, lng: 77.59 },
    });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'MISSING_IDEMPOTENCY_KEY');
});

test('20 parallel POST /api/orders with same Idempotency-Key create exactly one order', async () => {
  const { state, pool, dispatchQueue } = makeOrderDb();
  const app = createApp({ pool, dispatchQueue, jwtSecret: JWT_SECRET });

  const customerId = crypto.randomUUID();
  const restaurantId = crypto.randomUUID();
  state.restaurants.set(restaurantId, { id: restaurantId, owner_id: crypto.randomUUID() });

  const token = signToken({ id: customerId, role: 'customer' }, JWT_SECRET);
  const body = {
    restaurant_id: restaurantId,
    items: [
      { name: 'Pizza', qty: 2, price: 300 },
      { name: 'Garlic Bread', qty: 1, price: 150 },
    ],
    delivery: { lat: 12.9716, lng: 77.5946 },
  };

  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'idem-parallel-1')
        .send(body),
    ),
  );

  assert.equal(state.orders.size, 1);
  assert.equal(state.orderEvents.length, 1);

  const expectedId = [...state.orders.keys()][0];
  for (const res of responses) {
    assert.equal(res.status, 201);
    assert.equal(res.body.id, expectedId);
    assert.equal(res.body.status, 'PLACED');
    assert.equal(res.body.total, 750);
  }

  // Same key with different body returns 422
  const reused = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', 'idem-parallel-1')
    .send({ ...body, items: [{ name: 'Different', qty: 1, price: 999 }] });

  assert.equal(reused.status, 422);
  assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('every illegal state transition is rejected with 409', () => {
  const dummyOrder = (status) => ({
    status,
    payment_status: 'paid',
    customer_id: 'c1',
    restaurant_owner_id: 'r1',
    rider_user_id: 'd1',
  });

  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      if (TRANSITION_TABLE[`${from}->${to}`]) continue;
      assert.throws(
        () => assertCanTransition({ id: 'a1', role: 'admin' }, dummyOrder(from), to),
        (err) => err.status === 409 && err.code === 'ILLEGAL_TRANSITION',
        `expected ${from} -> ${to} to be rejected`,
      );
    }
  }
});

test('order lifecycle enforces payment, role, dispatch-after-commit, and single load release', async () => {
  const { state, pool, dispatchQueue } = makeOrderDb();
  const app = createApp({ pool, dispatchQueue, jwtSecret: JWT_SECRET });

  const customerId = crypto.randomUUID();
  const restOwnerId = crypto.randomUUID();
  const restaurantId = crypto.randomUUID();
  const riderUserId = crypto.randomUUID();
  const riderId = crypto.randomUUID();
  const otherRiderUserId = crypto.randomUUID();

  state.restaurants.set(restaurantId, { id: restaurantId, owner_id: restOwnerId });
  state.riders.set(riderId, { id: riderId, user_id: riderUserId, load: 1, capacity: 2 });

  const customerToken = signToken({ id: customerId, role: 'customer' }, JWT_SECRET);
  const restToken = signToken({ id: restOwnerId, role: 'restaurant' }, JWT_SECRET);
  const riderToken = signToken({ id: riderUserId, role: 'rider' }, JWT_SECRET);
  const otherRiderToken = signToken({ id: otherRiderUserId, role: 'rider' }, JWT_SECRET);
  const adminToken = signToken({ id: crypto.randomUUID(), role: 'admin' }, JWT_SECRET);

  const created = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', 'lifecycle-1')
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Pasta', qty: 1, price: 400 }],
      delivery: { lat: 12.97, lng: 77.59 },
    });
  const orderId = created.body.id;

  // GET /api/orders/:id ownership check
  const forbiddenGet = await request(app)
    .get(`/api/orders/${orderId}`)
    .set('Authorization', `Bearer ${otherRiderToken}`);
  assert.equal(forbiddenGet.status, 403);

  const ownerGet = await request(app)
    .get(`/api/orders/${orderId}`)
    .set('Authorization', `Bearer ${customerToken}`);
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.body.id, orderId);

  // Restaurant cannot accept unpaid order
  const unpaidAccept = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'ACCEPTED' });
  assert.equal(unpaidAccept.status, 409);
  assert.equal(unpaidAccept.body.error.code, 'PAYMENT_REQUIRED');

  // Mark paid, then accept
  state.orders.get(orderId).payment_status = 'paid';
  const accepted = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'ACCEPTED' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');

  // Customer cannot cancel after ACCEPTED
  const lateCancel = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${customerToken}`)
    .send({ status: 'CANCELLED' });
  assert.equal(lateCancel.status, 403);

  // Restaurant moves to READY -> enqueues dispatch job AFTER commit
  const commitsBeforeReady = state.commitEvents.length;
  const ready = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'READY' });
  assert.equal(ready.status, 200);
  assert.equal(state.enqueuedJobs.length, 1);
  assert.equal(state.enqueuedJobs[0].data.orderId, orderId);
  assert.ok(state.enqueuedJobs[0].commitCountAtEnqueue > commitsBeforeReady);

  // Restaurant cannot cancel at READY (admin can)
  const restCancelReady = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'CANCELLED' });
  assert.equal(restCancelReady.status, 403);

  // Assign rider & add a pending offer
  state.orders.get(orderId).rider_id = riderId;
  state.offers.push({ order_id: orderId, status: 'pending' });

  // Unassigned rider cannot pick up
  const wrongRider = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${otherRiderToken}`)
    .send({ status: 'PICKED_UP' });
  assert.equal(wrongRider.status, 403);

  // Assigned rider picks up
  const pickedUp = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${riderToken}`)
    .send({ status: 'PICKED_UP' });
  assert.equal(pickedUp.status, 200);

  // Admin cannot cancel once PICKED_UP
  const adminCancelLate = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ status: 'CANCELLED' });
  assert.equal(adminCancelLate.status, 409);

  // Assigned rider delivers twice concurrently -> load released once & offer expired
  const [del1, del2] = await Promise.all([
    request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'DELIVERED' }),
    request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'DELIVERED' }),
  ]);

  const statuses = [del1.status, del2.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(state.riders.get(riderId).load, 0);
  assert.equal(state.offers[0].status, 'expired');
});
