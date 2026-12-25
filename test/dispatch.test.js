const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/lib/auth');
const { dispatchOrder, expireOffer, sweepStrandedOrders } = require('../src/modules/dispatch/service');
const { RIDERS_GEO_KEY, RIDERS_LAST_SEEN_KEY } = require('../src/modules/riders/location');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function makeLockingPool() {
  const state = {
    restaurants: new Map(),
    riders: new Map(),
    orders: new Map(),
    offers: new Map(),
    orderEvents: [],
    orderLocks: new Map(),
    enqueuedJobs: [],
    nowMs: 1_700_000_000_000,
  };

  const lockOrder = async (orderId) => {
    while (state.orderLocks.has(orderId)) {
      await state.orderLocks.get(orderId);
    }
    let release;
    const p = new Promise((resolve) => {
      release = resolve;
    });
    state.orderLocks.set(orderId, p);
    return () => {
      state.orderLocks.delete(orderId);
      release();
    };
  };

  const makeClient = () => {
    const heldReleases = [];
    const txOps = [];

    const releaseAll = () => {
      while (heldReleases.length > 0) heldReleases.pop()();
    };

    const query = async (sql, params = []) => {
      if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
      if (sql === 'COMMIT') {
        txOps.length = 0;
        releaseAll();
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        while (txOps.length > 0) txOps.pop()();
        releaseAll();
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('JOIN restaurants r ON r.id = o.restaurant_id')) {
        const orderId = params[0];
        if (sql.includes('FOR UPDATE')) {
          heldReleases.push(await lockOrder(orderId));
        }
        const order = state.orders.get(orderId);
        if (!order) return { rows: [], rowCount: 0 };
        const rest = state.restaurants.get(order.restaurant_id);
        const rider = order.rider_id ? state.riders.get(order.rider_id) : null;
        return {
          rows: [
            {
              ...order,
              rest_lat: rest.lat,
              rest_lng: rest.lng,
              restaurant_owner_id: rest.owner_id,
              rider_user_id: rider?.user_id || null,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('SELECT id, status, rider_id') && sql.includes('FROM orders')) {
        const orderId = params[0];
        if (sql.includes('FOR UPDATE')) {
          heldReleases.push(await lockOrder(orderId));
        }
        const order = state.orders.get(orderId);
        return { rows: order ? [{ ...order }] : [], rowCount: order ? 1 : 0 };
      }

      if (sql.includes('SELECT id, user_id FROM riders')) {
        const rider = state.riders.get(params[0]);
        return { rows: rider ? [{ id: rider.id, user_id: rider.user_id }] : [], rowCount: rider ? 1 : 0 };
      }

      if (sql.includes('SELECT id, expires_at') && sql.includes('FROM offers')) {
        const rows = [...state.offers.values()].filter(
          (f) => f.order_id === params[0] && f.status === 'pending',
        );
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT rider_id FROM offers')) {
        const rows = [...state.offers.values()]
          .filter((f) => f.order_id === params[0])
          .map((f) => ({ rider_id: f.rider_id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT id, order_id, rider_id FROM offers WHERE id = $1')) {
        const f = state.offers.get(params[0]);
        return { rows: f ? [{ id: f.id, order_id: f.order_id, rider_id: f.rider_id }] : [], rowCount: f ? 1 : 0 };
      }

      if (sql.includes('SELECT id AS offer_id, order_id')) {
        const riderId = params[0];
        const rows = [...state.offers.values()]
          .filter(
            (f) =>
              f.rider_id === riderId &&
              f.status === 'pending' &&
              new Date(f.expires_at).getTime() > state.nowMs,
          )
          .map((f) => ({ offer_id: f.id, order_id: f.order_id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SELECT id, order_id') && sql.includes("expires_at <= NOW()")) {
        const rows = [...state.offers.values()]
          .filter((f) => f.status === 'pending' && new Date(f.expires_at).getTime() <= state.nowMs)
          .map((f) => ({ id: f.id, order_id: f.order_id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('NOT EXISTS')) {
        const rows = [...state.orders.values()]
          .filter((o) => {
            if (o.status !== 'READY' || o.rider_id !== null) return false;
            const hasLive = [...state.offers.values()].some(
              (f) =>
                f.order_id === o.id &&
                f.status === 'pending' &&
                new Date(f.expires_at).getTime() > state.nowMs,
            );
            return !hasLive;
          })
          .map((o) => ({ id: o.id }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('SET load = load + 1')) {
        const rider = state.riders.get(params[0]);
        if (!rider || rider.load >= rider.capacity) return { rows: [], rowCount: 0 };
        rider.load += 1;
        txOps.push(() => {
          rider.load -= 1;
        });
        return { rows: [{ id: rider.id }], rowCount: 1 };
      }

      if (sql.includes('SET load = GREATEST(load - 1, 0)')) {
        const rider = state.riders.get(params[0]);
        if (!rider) return { rows: [], rowCount: 0 };
        const prev = rider.load;
        rider.load = Math.max(rider.load - 1, 0);
        txOps.push(() => {
          rider.load = prev;
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO offers')) {
        const [order_id, rider_id, ttlSec] = params;
        const hasPending = [...state.offers.values()].some(
          (f) => f.order_id === order_id && f.status === 'pending',
        );
        if (hasPending) {
          const err = new Error('duplicate pending offer');
          err.code = '23505';
          throw err;
        }
        const offer = {
          id: crypto.randomUUID(),
          order_id,
          rider_id,
          status: 'pending',
          expires_at: new Date(state.nowMs + ttlSec * 1000).toISOString(),
        };
        state.offers.set(offer.id, offer);
        txOps.push(() => state.offers.delete(offer.id));
        return { rows: [{ ...offer }], rowCount: 1 };
      }

      if (sql.includes("SET status = 'accepted'")) {
        const [offerId, riderId] = params;
        const f = state.offers.get(offerId);
        if (
          !f ||
          f.rider_id !== riderId ||
          f.status !== 'pending' ||
          new Date(f.expires_at).getTime() <= state.nowMs
        ) {
          return { rows: [], rowCount: 0 };
        }
        const prev = f.status;
        f.status = 'accepted';
        txOps.push(() => {
          f.status = prev;
        });
        return { rows: [{ id: f.id, order_id: f.order_id, rider_id: f.rider_id }], rowCount: 1 };
      }

      if (sql.includes("SET status = 'expired'") && sql.includes('WHERE id = $1 AND order_id = $2')) {
        const [offerId, orderId] = params;
        const f = state.offers.get(offerId);
        if (!f || f.order_id !== orderId || f.status !== 'pending') {
          return { rows: [], rowCount: 0 };
        }
        f.status = 'expired';
        txOps.push(() => {
          f.status = 'pending';
        });
        return { rows: [{ id: f.id, order_id: f.order_id, rider_id: f.rider_id }], rowCount: 1 };
      }

      if (sql.includes("SET status = 'expired'") && sql.includes('WHERE order_id = $1')) {
        const orderId = params[0];
        const expired = [];
        for (const f of state.offers.values()) {
          if (f.order_id === orderId && f.status === 'pending') {
            f.status = 'expired';
            expired.push({ rider_id: f.rider_id });
            txOps.push(() => {
              f.status = 'pending';
            });
          }
        }
        return { rows: expired, rowCount: expired.length };
      }

      if (sql.includes('SET rider_id = $1')) {
        const [riderId, orderId] = params;
        const o = state.orders.get(orderId);
        if (!o || o.rider_id !== null || o.status !== 'READY') return { rows: [], rowCount: 0 };
        o.rider_id = riderId;
        txOps.push(() => {
          o.rider_id = null;
        });
        return { rows: [{ id: o.id, status: o.status, rider_id: o.rider_id }], rowCount: 1 };
      }

      if (sql.includes('UPDATE orders') && sql.includes('SET status = $1')) {
        const [toStatus, orderId, fromStatus] = params;
        const o = state.orders.get(orderId);
        if (!o || o.status !== fromStatus) return { rows: [], rowCount: 0 };
        const prev = o.status;
        o.status = toStatus;
        txOps.push(() => {
          o.status = prev;
        });
        return { rows: [{ ...o }], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO order_events')) {
        state.orderEvents.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query: ${sql}`);
    };

    return { query, release: () => releaseAll() };
  };

  const pool = {
    query: async (sql, params) => makeClient().query(sql, params),
    connect: async () => makeClient(),
  };

  const dispatchQueue = {
    add: async (name, data, opts) => {
      state.enqueuedJobs.push({ name, data, opts });
    },
  };

  return { state, pool, dispatchQueue };
}

function makeSimpleGeoRedis(riders, nowFn) {
  const countsRequested = [];
  return {
    countsRequested,
    async geosearch(key, _fromLonLat, _lng, _lat, _byRadius, _radiusKm, _unit, _withDist, _asc, countKeyword, countVal) {
      if (key !== RIDERS_GEO_KEY) return [];
      const limit = countKeyword === 'COUNT' ? Number(countVal) : riders.length;
      countsRequested.push(limit);
      return riders.slice(0, limit).map((r, i) => [r.id, (0.5 + i * 0.05).toFixed(2)]);
    },
    async zmscore(key, ...members) {
      if (key !== RIDERS_LAST_SEEN_KEY) return [];
      return members.map(() => String(nowFn()));
    },
  };
}

test('parallel dispatch workers on one order create exactly one pending offer and reserve one slot', async () => {
  const { state, pool, dispatchQueue } = makeLockingPool();
  const restId = crypto.randomUUID();
  const orderId = crypto.randomUUID();
  const rider = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 0, capacity: 2 };

  state.restaurants.set(restId, { id: restId, owner_id: crypto.randomUUID(), lat: 12.97, lng: 77.59 });
  state.riders.set(rider.id, rider);
  state.orders.set(orderId, { id: orderId, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });

  const redis = makeSimpleGeoRedis([rider], () => state.nowMs);

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      dispatchOrder({ pool, redis, dispatchQueue, orderId, now: () => state.nowMs }),
    ),
  );

  assert.equal(results.filter((r) => r.status === 'offered').length, 1);
  assert.equal([...state.offers.values()].filter((f) => f.status === 'pending').length, 1);
  assert.equal(rider.load, 1);
  assert.equal(state.enqueuedJobs.filter((j) => j.name === 'expire-offer').length, 1);
});

test('many orders competing for one rider never exceed capacity', async () => {
  const { state, pool, dispatchQueue } = makeLockingPool();
  const restId = crypto.randomUUID();
  const rider = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 0, capacity: 2 };

  state.restaurants.set(restId, { id: restId, owner_id: crypto.randomUUID(), lat: 12.97, lng: 77.59 });
  state.riders.set(rider.id, rider);

  const orderIds = Array.from({ length: 6 }, () => {
    const id = crypto.randomUUID();
    state.orders.set(id, { id, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });
    return id;
  });

  const redis = makeSimpleGeoRedis([rider], () => state.nowMs);

  const results = await Promise.all(
    orderIds.map((orderId) =>
      dispatchOrder({ pool, redis, dispatchQueue, orderId, now: () => state.nowMs }),
    ),
  );

  assert.equal(results.filter((r) => r.status === 'offered').length, 2);
  assert.equal(results.filter((r) => r.status === 'no_rider_available').length, 4);
  assert.equal(rider.load, 2);
});

test('GET /api/riders/:id/offers, double accept, accept racing expiry, late accept, cancel racing accept, and sweeper', async () => {
  const { state, pool, dispatchQueue } = makeLockingPool();
  const restOwnerId = crypto.randomUUID();
  const restId = crypto.randomUUID();
  const rider1 = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 0, capacity: 2 };
  const rider2 = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 0, capacity: 2 };

  state.restaurants.set(restId, { id: restId, owner_id: restOwnerId, lat: 12.97, lng: 77.59 });
  state.riders.set(rider1.id, rider1);
  state.riders.set(rider2.id, rider2);

  const redis = makeSimpleGeoRedis([rider1, rider2], () => state.nowMs);
  const app = createApp({ pool, redis, dispatchQueue, jwtSecret: JWT_SECRET, now: () => state.nowMs });

  const rider1Token = signToken({ id: rider1.user_id, role: 'rider' }, JWT_SECRET);
  const adminToken = signToken({ id: crypto.randomUUID(), role: 'admin' }, JWT_SECRET);

  // 1. Dispatch order1 -> rider1, check GET offers shape, double accept
  const order1Id = crypto.randomUUID();
  state.orders.set(order1Id, { id: order1Id, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });
  const d1 = await dispatchOrder({ pool, redis, dispatchQueue, orderId: order1Id, now: () => state.nowMs });
  const offer1Id = d1.offer.id;

  const listRes = await request(app)
    .get(`/api/riders/${rider1.id}/offers`)
    .set('Authorization', `Bearer ${rider1Token}`);
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body, { offers: [{ offer_id: offer1Id, order_id: order1Id }] });

  const [accA, accB] = await Promise.all([
    request(app).post(`/api/riders/${rider1.id}/offers/${offer1Id}/accept`).set('Authorization', `Bearer ${rider1Token}`),
    request(app).post(`/api/riders/${rider1.id}/offers/${offer1Id}/accept`).set('Authorization', `Bearer ${rider1Token}`),
  ]);
  assert.deepEqual([accA.status, accB.status].sort(), [200, 409]);
  assert.equal(state.orders.get(order1Id).rider_id, rider1.id);
  // Load was NOT incremented again on accept
  assert.equal(rider1.load, 1);

  // 2. Late accept after expires_at (expiry job NOT run yet) -> 409
  const order2Id = crypto.randomUUID();
  state.orders.set(order2Id, { id: order2Id, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });
  const d2 = await dispatchOrder({ pool, redis, dispatchQueue, orderId: order2Id, now: () => state.nowMs });
  state.nowMs += 31_000;
  const lateAccept = await request(app)
    .post(`/api/riders/${rider1.id}/offers/${d2.offer.id}/accept`)
    .set('Authorization', `Bearer ${rider1Token}`);
  assert.equal(lateAccept.status, 409);

  // Sweeper expires overdue offer, releases slot, and re-enqueues dispatch
  const swept = await sweepStrandedOrders({ pool, dispatchQueue, now: () => state.nowMs });
  assert.equal(swept.expiredCount, 1);
  assert.ok(swept.enqueued.includes(order2Id));
  assert.equal(rider1.load, 1);

  // 3. Accept racing expiry on order3
  const order3Id = crypto.randomUUID();
  state.orders.set(order3Id, { id: order3Id, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });
  const d3 = await dispatchOrder({ pool, redis, dispatchQueue, orderId: order3Id, now: () => state.nowMs });
  const [raceAcc, raceExp] = await Promise.all([
    request(app).post(`/api/riders/${rider1.id}/offers/${d3.offer.id}/accept`).set('Authorization', `Bearer ${rider1Token}`),
    expireOffer({ pool, dispatchQueue, offerId: d3.offer.id, orderId: order3Id }),
  ]);
  const oneWon =
    (raceAcc.status === 200 && raceExp.status === 'skipped') ||
    (raceAcc.status === 409 && raceExp.status === 'expired');
  assert.equal(oneWon, true);

  // 4. Cancel racing accept on order4
  const order4Id = crypto.randomUUID();
  state.orders.set(order4Id, { id: order4Id, restaurant_id: restId, customer_id: crypto.randomUUID(), status: 'READY', rider_id: null, payment_status: 'paid' });
  const d4 = await dispatchOrder({ pool, redis, dispatchQueue, orderId: order4Id, now: () => state.nowMs });
  const [cancelRes, acceptRes] = await Promise.all([
    request(app)
      .post(`/api/orders/${order4Id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED' }),
    request(app)
      .post(`/api/riders/${d4.offer.rider_id}/offers/${d4.offer.id}/accept`)
      .set(
        'Authorization',
        `Bearer ${signToken({ id: state.riders.get(d4.offer.rider_id).user_id, role: 'rider' }, JWT_SECRET)}`,
      ),
  ]);
  assert.equal(cancelRes.status, 200);
  assert.ok([200, 409].includes(acceptRes.status));
  assert.equal(state.orders.get(order4Id).status, 'CANCELLED');
});

test('dispatchOrder widens past COUNT 20 when 25 nearer riders are at capacity', async () => {
  const { state, pool, dispatchQueue } = makeLockingPool();
  const restId = crypto.randomUUID();
  const orderId = crypto.randomUUID();
  state.restaurants.set(restId, { id: restId, owner_id: crypto.randomUUID(), lat: 12.97, lng: 77.59 });
  state.orders.set(orderId, {
    id: orderId,
    restaurant_id: restId,
    customer_id: crypto.randomUUID(),
    status: 'READY',
    rider_id: null,
    payment_status: 'paid',
  });

  // 25 nearer riders all at full capacity (load = 2, capacity = 2)
  const fullRiders = Array.from({ length: 25 }, () => {
    const r = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 2, capacity: 2 };
    state.riders.set(r.id, r);
    return r;
  });

  // 1 free rider farther away (index 25, beyond COUNT 20)
  const freeRider = { id: crypto.randomUUID(), user_id: crypto.randomUUID(), load: 0, capacity: 2 };
  state.riders.set(freeRider.id, freeRider);

  const redis = makeSimpleGeoRedis([...fullRiders, freeRider], () => state.nowMs);
  const res = await dispatchOrder({ pool, redis, dispatchQueue, orderId, now: () => state.nowMs });

  assert.equal(res.status, 'offered');
  assert.equal(res.offer.rider_id, freeRider.id);
  assert.equal(freeRider.load, 1);
  // Confirm it tried COUNT 20 first, then widened to COUNT 100
  assert.deepEqual(redis.countsRequested, [20, 100]);
});
