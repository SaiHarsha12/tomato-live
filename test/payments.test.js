const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signWebhookPayload } = require('../src/modules/payments/signature');

const WEBHOOK_SECRET = 'test-webhook-secret-at-least-16-chars';

function makePaymentDb() {
  const state = {
    orders: new Map(),
    webhookEvents: new Set(),
    orderEvents: [],
    inFlightLocks: new Map(),
  };

  const acquireLock = async (key) => {
    while (state.inFlightLocks.has(key)) {
      await state.inFlightLocks.get(key);
    }
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    state.inFlightLocks.set(key, promise);
    return () => {
      state.inFlightLocks.delete(key);
      release();
    };
  };

  const makeClient = () => {
    let heldLockRelease = null;
    let pendingEventId = null;
    let pendingOrderSnapshot = null;
    let pendingOrderEvents = [];

    const query = async (sql, params = []) => {
      if (sql === 'BEGIN') {
        pendingOrderEvents = [];
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'COMMIT') {
        state.orderEvents.push(...pendingOrderEvents);
        pendingEventId = null;
        pendingOrderSnapshot = null;
        if (heldLockRelease) {
          heldLockRelease();
          heldLockRelease = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        if (pendingEventId) {
          state.webhookEvents.delete(pendingEventId);
          pendingEventId = null;
        }
        if (pendingOrderSnapshot) {
          state.orders.set(pendingOrderSnapshot.id, pendingOrderSnapshot);
          pendingOrderSnapshot = null;
        }
        if (heldLockRelease) {
          heldLockRelease();
          heldLockRelease = null;
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('INSERT INTO webhook_events')) {
        const [eventId] = params;
        if (state.webhookEvents.has(eventId)) {
          if (state.inFlightLocks.has(eventId)) {
            await state.inFlightLocks.get(eventId);
          }
          return state.webhookEvents.has(eventId)
            ? { rows: [], rowCount: 0 }
            : query(sql, params);
        }
        heldLockRelease = await acquireLock(eventId);
        pendingEventId = eventId;
        state.webhookEvents.add(eventId);
        return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };
      }

      if (sql.includes('SELECT id, status, payment_status, total')) {
        const [orderId] = params;
        const order = state.orders.get(orderId);
        return { rows: order ? [{ ...order }] : [], rowCount: order ? 1 : 0 };
      }

      if (sql.includes('UPDATE orders')) {
        const [orderId] = params;
        const order = state.orders.get(orderId);
        await new Promise((r) => setTimeout(r, 10));
        pendingOrderSnapshot = { ...order };
        order.payment_status = 'paid';
        return { rows: [{ ...order }], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO order_events')) {
        pendingOrderEvents.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query: ${sql}`);
    };

    return { query, release: () => {} };
  };

  return {
    state,
    pool: {
      query: async (sql, params) => makeClient().query(sql, params),
      connect: async () => makeClient(),
    },
  };
}

test('valid webhook marks order paid and records event', async () => {
  const { state, pool } = makePaymentDb();
  const orderId = crypto.randomUUID();
  state.orders.set(orderId, {
    id: orderId,
    status: 'PLACED',
    payment_status: 'pending',
    total: 750,
  });

  const app = createApp({ pool, webhookSecret: WEBHOOK_SECRET });
  const rawBody = JSON.stringify({ event_id: 'evt_1', order_id: orderId, amount: 750 });
  const sig = signWebhookPayload(rawBody, WEBHOOK_SECRET);

  const res = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sig)
    .send(rawBody);

  assert.equal(res.status, 200);
  assert.equal(res.body.payment_status, 'paid');
  assert.equal(res.body.status, 'PLACED');
  assert.equal(state.orders.get(orderId).payment_status, 'paid');
  assert.equal(state.webhookEvents.has('evt_1'), true);
});

test('missing, malformed, forged, tampered, and stale signatures are rejected with 401', async () => {
  const { state, pool } = makePaymentDb();
  const orderId = crypto.randomUUID();
  state.orders.set(orderId, { id: orderId, status: 'PLACED', payment_status: 'pending', total: 500 });

  const app = createApp({ pool, webhookSecret: WEBHOOK_SECRET });
  const rawBody = JSON.stringify({ event_id: 'evt_bad', order_id: orderId, amount: 500 });

  const missing = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .send(rawBody);
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, 'INVALID_SIGNATURE');

  const malformed = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', 'garbage-header')
    .send(rawBody);
  assert.equal(malformed.status, 401);
  assert.equal(malformed.body.error.code, 'INVALID_SIGNATURE');

  const forged = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, 'wrong-secret-00000000'))
    .send(rawBody);
  assert.equal(forged.status, 401);
  assert.equal(forged.body.error.code, 'INVALID_SIGNATURE');

  const tamperedBody = JSON.stringify({ event_id: 'evt_bad', order_id: orderId, amount: 1 });
  const tampered = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, WEBHOOK_SECRET))
    .send(tamperedBody);
  assert.equal(tampered.status, 401);
  assert.equal(tampered.body.error.code, 'INVALID_SIGNATURE');

  const oldTs = Math.floor(Date.now() / 1000) - 301;
  const stalePast = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, WEBHOOK_SECRET, oldTs))
    .send(rawBody);
  assert.equal(stalePast.status, 401);
  assert.equal(stalePast.body.error.code, 'STALE_SIGNATURE');

  const futureTs = Math.floor(Date.now() / 1000) + 301;
  const staleFuture = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, WEBHOOK_SECRET, futureTs))
    .send(rawBody);
  assert.equal(staleFuture.status, 401);
  assert.equal(staleFuture.body.error.code, 'STALE_SIGNATURE');

  assert.equal(state.orders.get(orderId).payment_status, 'pending');
  assert.equal(state.webhookEvents.size, 0);
});

test('wrong amount returns 422 and rolls back both event and order update', async () => {
  const { state, pool } = makePaymentDb();
  const orderId = crypto.randomUUID();
  state.orders.set(orderId, { id: orderId, status: 'PLACED', payment_status: 'pending', total: 500 });

  const app = createApp({ pool, webhookSecret: WEBHOOK_SECRET });
  const rawBody = JSON.stringify({ event_id: 'evt_amt', order_id: orderId, amount: 499 });

  const res = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, WEBHOOK_SECRET))
    .send(rawBody);

  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'AMOUNT_MISMATCH');
  assert.equal(state.orders.get(orderId).payment_status, 'pending');
  assert.equal(state.webhookEvents.has('evt_amt'), false);
});

test('payment for a CANCELLED order does not revive it', async () => {
  const { state, pool } = makePaymentDb();
  const orderId = crypto.randomUUID();
  state.orders.set(orderId, {
    id: orderId,
    status: 'CANCELLED',
    payment_status: 'pending',
    total: 500,
  });

  const app = createApp({ pool, webhookSecret: WEBHOOK_SECRET });
  const rawBody = JSON.stringify({ event_id: 'evt_cancelled', order_id: orderId, amount: 500 });

  const res = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(rawBody, WEBHOOK_SECRET))
    .send(rawBody);

  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'CANCELLED');
  assert.equal(state.orders.get(orderId).status, 'CANCELLED');
});

test('replayed and concurrent duplicate webhook events return 409 for duplicates', async () => {
  const { state, pool } = makePaymentDb();
  const orderId = crypto.randomUUID();
  state.orders.set(orderId, { id: orderId, status: 'PLACED', payment_status: 'pending', total: 500 });

  const app = createApp({ pool, webhookSecret: WEBHOOK_SECRET });
  const rawBody = JSON.stringify({ event_id: 'evt_dup', order_id: orderId, amount: 500 });
  const sig = signWebhookPayload(rawBody, WEBHOOK_SECRET);

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sig)
        .send(rawBody),
    ),
  );

  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes.filter((c) => c === 200).length, 1);
  assert.deepEqual(codes.filter((c) => c === 409).length, 9);
  assert.equal(state.orderEvents.length, 1);

  // Subsequent replay also returns 409
  const replay = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sig)
    .send(rawBody);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, 'DUPLICATE_WEBHOOK');
});
