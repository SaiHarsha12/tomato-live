const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/lib/auth');
const { trackingChannelForOrder } = require('../src/modules/riders/location');
const { calculateEta, haversineKm } = require('../src/modules/tracking/eta');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

test('calculateEta handles no rider, pre-pickup, post-pickup, and terminal states', () => {
  const rest = { lat: 12.9716, lng: 77.5946 };
  const cust = { lat: 13.0016, lng: 77.5946 }; // ~3.34 km north
  const nearRest = { lat: 12.9726, lng: 77.5946 }; // ~0.11 km from rest
  const farFromRest = { lat: 12.9116, lng: 77.5946 }; // ~6.67 km from rest
  const nowMs = 1_700_000_000_000;

  // No rider
  const noRider = calculateEta({
    status: 'READY',
    riderLocation: null,
    restaurantLocation: rest,
    deliveryLocation: cust,
    nowMs,
  });
  assert.equal(noRider.eta_minutes, null);
  assert.equal(noRider.basis, 'no_rider_assigned');

  // Pre-pickup: food ready later than rider arrival
  const foodLater = calculateEta({
    status: 'ACCEPTED',
    riderLocation: nearRest,
    restaurantLocation: rest,
    deliveryLocation: cust,
    foodReadyAtMs: nowMs + 15 * 60_000,
    nowMs,
  });
  assert.equal(foodLater.basis, 'pre_pickup_food_ready');
  assert.ok(foodLater.eta_minutes > 15);

  // Pre-pickup: rider arrival later than food ready
  const riderLater = calculateEta({
    status: 'READY',
    riderLocation: farFromRest,
    restaurantLocation: rest,
    deliveryLocation: cust,
    foodReadyAtMs: nowMs,
    nowMs,
  });
  assert.equal(riderLater.basis, 'pre_pickup_rider_arrival');
  assert.ok(riderLater.eta_minutes > foodLater.eta_minutes);

  // Post-pickup: rider to customer only
  const expectedPostMin = Math.ceil(((haversineKm(nearRest, cust) * 1.3) / 20) * 60);
  const postPickup = calculateEta({
    status: 'PICKED_UP',
    riderLocation: nearRest,
    restaurantLocation: rest,
    deliveryLocation: cust,
    nowMs,
  });
  assert.equal(postPickup.basis, 'post_pickup_rider_to_customer');
  assert.equal(postPickup.eta_minutes, expectedPostMin);

  // Terminal states
  assert.equal(
    calculateEta({ status: 'DELIVERED', riderLocation: nearRest, restaurantLocation: rest, deliveryLocation: cust }).eta_minutes,
    0,
  );
  assert.equal(
    calculateEta({ status: 'CANCELLED', riderLocation: nearRest, restaurantLocation: rest, deliveryLocation: cust }).eta_minutes,
    null,
  );
});

test('GET /api/orders/:id/track enforces owning customer or admin authorisation', async () => {
  const orderId = crypto.randomUUID();
  const customerId = crypto.randomUUID();

  const pool = {
    async query() {
      return {
        rows: [
          {
            id: orderId,
            customer_id: customerId,
            rider_id: null,
            status: 'PLACED',
            payment_status: 'pending',
            delivery_lat: 12.99,
            delivery_lng: 77.61,
            rest_lat: 12.97,
            rest_lng: 77.59,
          },
        ],
        rowCount: 1,
      };
    },
  };

  const app = createApp({ pool, jwtSecret: JWT_SECRET });

  const missing = await request(app).get(`/api/orders/${orderId}/track`);
  assert.equal(missing.status, 401);

  for (const role of ['customer', 'restaurant', 'rider']) {
    const otherToken = signToken({ id: crypto.randomUUID(), role }, JWT_SECRET);
    const res = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${otherToken}`);
    assert.equal(res.status, 403, `expected 403 for unrelated ${role}`);
  }
});

test('GET /api/orders/:id/track streams snapshot, location, status, eta, heartbeat, and cleans up on disconnect', async () => {
  const orderId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const riderId = crypto.randomUUID();
  const channel = trackingChannelForOrder(orderId);

  const subscriber = new EventEmitter();
  let unsubscribedChannel = null;
  let quitCalled = false;
  subscriber.subscribe = async () => {};
  subscriber.unsubscribe = async (ch) => {
    unsubscribedChannel = ch;
  };
  subscriber.quit = async () => {
    quitCalled = true;
  };

  const pool = {
    async query() {
      return {
        rows: [
          {
            id: orderId,
            customer_id: customerId,
            rider_id: riderId,
            status: 'READY',
            payment_status: 'paid',
            delivery_lat: 13.0,
            delivery_lng: 77.6,
            rest_lat: 12.97,
            rest_lng: 77.59,
          },
        ],
        rowCount: 1,
      };
    },
  };

  const redis = {
    async geopos() {
      return [[String(77.591), String(12.971)]];
    },
  };

  const app = createApp({
    pool,
    redis,
    createSubscriber: () => subscriber,
    trackingConfig: { heartbeatMs: 40, roadFactor: 1.3, speedKmh: 20 },
    jwtSecret: JWT_SECRET,
  });

  const server = app.listen(0);
  const { port } = server.address();
  const token = signToken({ id: customerId, role: 'customer' }, JWT_SECRET);

  try {
    let raw = '';
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/orders/${orderId}/track`,
          headers: { Authorization: `Bearer ${token}` },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(res.headers['content-type'], /text\/event-stream/);

          let published = false;
          res.on('data', (chunk) => {
            raw += chunk.toString('utf8');
            if (!published && raw.includes('event: snapshot')) {
              published = true;
              subscriber.emit(
                'message',
                channel,
                JSON.stringify({
                  type: 'rider_location',
                  order_id: orderId,
                  rider_id: riderId,
                  lat: 12.975,
                  lng: 77.595,
                  ts: Date.now(),
                }),
              );
              subscriber.emit(
                'message',
                channel,
                JSON.stringify({
                  type: 'status_change',
                  order_id: orderId,
                  from_status: 'READY',
                  status: 'PICKED_UP',
                  rider_id: riderId,
                  ts: Date.now(),
                }),
              );
            }
            if (raw.includes('event: status') && raw.includes(': heartbeat')) {
              req.destroy();
              setTimeout(resolve, 150);
            }
          });
          res.on('error', () => {});
        },
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    assert.match(raw, /event: snapshot/);
    assert.match(raw, /event: rider_location/);
    assert.match(raw, /event: status/);
    assert.match(raw, /event: eta/);
    assert.match(raw, /post_pickup_rider_to_customer/);
    assert.match(raw, /: heartbeat/);

    assert.equal(unsubscribedChannel, channel);
    // Shared subscriber hub keeps the single connection open across clients (not quit per client).
    assert.equal(quitCalled, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('multiple SSE clients share a single Redis subscriber connection', async () => {
  const { createSharedSubscriberHub } = require('../src/modules/tracking/pubsub');
  const { EventEmitter: EE } = require('node:events');

  let createCalls = 0;
  const sub = new EE();
  const subscribed = [];
  const unsubscribed = [];
  let quitCalls = 0;
  sub.subscribe = async (ch) => subscribed.push(ch);
  sub.unsubscribe = async (ch) => unsubscribed.push(ch);
  sub.quit = async () => { quitCalls += 1; };

  const hub = createSharedSubscriberHub({
    createSubscriber: () => {
      createCalls += 1;
      return sub;
    },
  });

  const gotA = [];
  const gotB = [];
  const unsubA = await hub.subscribe('order:1:tracking', (msg) => gotA.push(msg));
  const unsubB = await hub.subscribe('order:1:tracking', (msg) => gotB.push(msg));

  assert.equal(createCalls, 1);
  assert.deepEqual(subscribed, ['order:1:tracking']);

  sub.emit('message', 'order:1:tracking', 'hello');
  assert.deepEqual(gotA, ['hello']);
  assert.deepEqual(gotB, ['hello']);

  unsubA();
  assert.equal(unsubscribed.length, 0); // B is still subscribed

  unsubB();
  assert.deepEqual(unsubscribed, ['order:1:tracking']); // last client left

  await hub.close();
  assert.equal(quitCalls, 1);
});

test('shared Redis subscriber hub automatically resubscribes active channels after reconnect', async () => {
  const { createSharedSubscriberHub } = require('../src/modules/tracking/pubsub');
  const { EventEmitter: EE } = require('node:events');

  const sub = new EE();
  const subscribeCalls = [];
  sub.subscribe = async (...chs) => subscribeCalls.push(chs);
  sub.unsubscribe = async () => {};
  sub.quit = async () => {};

  const hub = createSharedSubscriberHub({ createSubscriber: () => sub });
  await hub.subscribe('order:10:tracking', () => {});
  await hub.subscribe('order:20:tracking', () => {});

  // First 'ready' fires on initial connect; ignore duplicate subscribe on initial connect
  sub.emit('ready');
  assert.equal(subscribeCalls.length, 2);

  // Subsequent 'ready' fires after Redis reconnect -> must resubscribe all active channels
  sub.emit('ready');
  assert.deepEqual(subscribeCalls[2].sort(), ['order:10:tracking', 'order:20:tracking']);

  await hub.close();
});
