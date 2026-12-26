#!/usr/bin/env node
/**
 * Tomato Live end-to-end load & invariant simulator.
 *
 * Strictly scoped to order IDs created in THIS run so leftover orders from
 * earlier runs never distort counts, delivery completion, or invariants.
 *
 * Usage:
 *   node scripts/simulate.js http://localhost:3001
 *   node scripts/simulate.js https://tomato-live-63vs.onrender.com --burst   # 300 orders over 2 minutes
 *
 * Required env vars:
 *   PAYMENT_WEBHOOK_SECRET  - must match the target server's secret to sign webhooks
 * Optional env vars:
 *   DATABASE_URL            - if set, runs scoped Postgres invariant checks at the end
 */
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { signWebhookPayload } = require('../src/modules/payments/signature');

function parseArgs(argv) {
  const args = argv.slice(2);
  const baseUrl = (args.find((a) => !a.startsWith('--')) || 'http://localhost:3001').replace(/\/+$/, '');
  const burst = args.includes('--burst');

  const getNum = (flag, fallback) => {
    const match = args.find((a) => a.startsWith(`${flag}=`));
    if (!match) return fallback;
    const val = Number(match.split('=')[1]);
    return Number.isFinite(val) ? val : fallback;
  };

  return {
    baseUrl,
    riders: getNum('--riders', 100),
    restaurants: getNum('--restaurants', 10),
    customers: getNum('--customers', 25),
    orders: getNum('--orders', burst ? 300 : 200),
    durationSeconds: getNum('--duration', burst ? 120 : 0),
    riderCapacity: getNum('--capacity', 2),
    ignoreRate: getNum('--ignore-rate', 0.2),
    // 2.5s interval for 100 riders = ~40 offer polls/sec total (well under 100/sec).
    offerPollIntervalMs: getNum('--poll-ms', 2500),
    // Keep pinging/polling up to 4 minutes after the last order is submitted.
    settleSeconds: getNum('--settle', 240),
    lat: getNum('--lat', 12.9716),
    lng: getNum('--lng', 77.5946),
  };
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

function createMetrics() {
  const latencies = new Map();
  const failures = new Map();

  return {
    record(label, ms, ok) {
      if (!latencies.has(label)) latencies.set(label, []);
      latencies.get(label).push(ms);
      if (!ok) failures.set(label, (failures.get(label) || 0) + 1);
    },
    summary() {
      const out = {};
      for (const [label, list] of latencies.entries()) {
        out[label] = {
          count: list.length,
          failures: failures.get(label) || 0,
          p50Ms: percentile(list, 50),
          p95Ms: percentile(list, 95),
          p99Ms: percentile(list, 99),
          maxMs: Math.round(Math.max(...list)),
        };
      }
      return out;
    },
  };
}

async function timedFetch(metrics, label, url, options = {}) {
  const start = performance.now();
  try {
    const res = await fetch(url, options);
    const ms = performance.now() - start;
    metrics.record(label, ms, res.ok);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_err) {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, body: json };
  } catch (err) {
    metrics.record(label, performance.now() - start, false);
    return { ok: false, status: 0, body: { error: err.message } };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTerminalStatus(status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

async function main() {
  const cfg = parseArgs(process.argv);
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('PAYMENT_WEBHOOK_SECRET env var is required to sign payment webhooks.');
    process.exit(1);
  }

  const metrics = createMetrics();
  console.log('Starting Tomato Live simulation:', cfg);

  // 1. Create actors via /api/eval/actors
  const actorsRes = await timedFetch(metrics, 'eval_actors', `${cfg.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: cfg.lat, lng: cfg.lng },
      rider_capacity: cfg.riderCapacity,
    }),
  });

  if (!actorsRes.ok) {
    console.error('Failed to create eval actors:', actorsRes.status, actorsRes.body);
    process.exit(1);
  }

  const { riders, restaurants, customers } = actorsRes.body;
  const riderIds = riders.map((r) => r.id);
  console.log(`Created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers.`);

  // Strict per-run tracking state
  const thisRunOrderIds = [];
  const thisRunOrderSet = new Set();
  const restaurantByOrder = new Map();
  const readyAtByOrder = new Map(); // orderId -> performance.now()
  const firstOfferMsByOrder = new Map(); // orderId -> ms from READY to first seen offer
  const terminalOrders = new Set(); // orderId whose status reached DELIVERED or CANCELLED
  const ignoredOffers = new Set();
  const acceptedOrdersByOffer = new Map();
  const activeCountByRider = new Map(); // riderId -> current active count
  let maxActiveOrdersPerRider = 0;

  let stopBackground = false;
  const deliveryTasks = [];

  // 2. Start 5-second rider location pings
  const pingLoop = (async () => {
    while (!stopBackground) {
      await Promise.all(
        riders.map((rider) =>
          timedFetch(metrics, 'rider_location', `${cfg.baseUrl}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              lat: cfg.lat + (Math.random() - 0.5) * 0.02,
              lng: cfg.lng + (Math.random() - 0.5) * 0.02,
            }),
          }),
        ),
      );
      await sleep(5_000);
    }
  })();

  function trackRiderAccept(riderId) {
    const next = (activeCountByRider.get(riderId) || 0) + 1;
    activeCountByRider.set(riderId, next);
    if (next > maxActiveOrdersPerRider) maxActiveOrdersPerRider = next;
  }

  function trackRiderRelease(riderId) {
    const next = Math.max((activeCountByRider.get(riderId) || 0) - 1, 0);
    activeCountByRider.set(riderId, next);
  }

  async function completeDelivery(rider, orderId) {
    await sleep(1_500);
    const pickupRes = await timedFetch(
      metrics,
      'order_picked_up',
      `${cfg.baseUrl}/api/orders/${orderId}/status`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      },
    );
    if (!pickupRes.ok) {
      if (pickupRes.body?.status && isTerminalStatus(pickupRes.body.status)) {
        terminalOrders.add(orderId);
        trackRiderRelease(rider.id);
      }
      return;
    }

    await sleep(2_500);
    const deliverRes = await timedFetch(
      metrics,
      'order_delivered',
      `${cfg.baseUrl}/api/orders/${orderId}/status`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      },
    );
    if (deliverRes.ok) {
      terminalOrders.add(orderId);
      trackRiderRelease(rider.id);
    }
  }

  // 3. Offer polling + accept + delivery loop (< 100 polls/sec total, strictly THIS run's orders)
  const acceptLoop = (async () => {
    while (!stopBackground) {
      const batchStart = Date.now();
      for (let i = 0; i < riders.length; i += 10) {
        if (stopBackground) break;
        const slice = riders.slice(i, i + 10);
        await Promise.all(
          slice.map(async (rider) => {
            const offersRes = await timedFetch(
              metrics,
              'rider_list_offers',
              `${cfg.baseUrl}/api/riders/${rider.id}/offers`,
              { headers: { Authorization: `Bearer ${rider.token}` } },
            );
            if (!offersRes.ok || !Array.isArray(offersRes.body?.offers)) return;

            for (const offer of offersRes.body.offers) {
              // Ignore offers belonging to earlier runs.
              if (!thisRunOrderSet.has(offer.order_id)) continue;

              // Record READY -> first offer latency once per order.
              if (!firstOfferMsByOrder.has(offer.order_id) && readyAtByOrder.has(offer.order_id)) {
                firstOfferMsByOrder.set(
                  offer.order_id,
                  performance.now() - readyAtByOrder.get(offer.order_id),
                );
              }

              if (ignoredOffers.has(offer.offer_id)) continue;
              if (Math.random() < cfg.ignoreRate) {
                ignoredOffers.add(offer.offer_id);
                continue;
              }

              const acceptRes = await timedFetch(
                metrics,
                'rider_accept_offer',
                `${cfg.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
                {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rider.token}` },
                },
              );
              if (acceptRes.ok) {
                acceptedOrdersByOffer.set(offer.offer_id, offer.order_id);
                trackRiderAccept(rider.id);
                deliveryTasks.push(completeDelivery(rider, offer.order_id));
              }
            }
          }),
        );
        await sleep(Math.max(100, Math.floor(cfg.offerPollIntervalMs / 10)));
      }
      const elapsed = Date.now() - batchStart;
      if (elapsed < cfg.offerPollIntervalMs) {
        await sleep(cfg.offerPollIntervalMs - elapsed);
      }
    }
  })();

  // 4. Create, pay (signed webhook), accept, and mark READY for all orders in this run
  const spacingMs = cfg.durationSeconds > 0 ? (cfg.durationSeconds * 1000) / cfg.orders : 0;

  const processOrder = async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const idemKey = `sim-${Date.now()}-${i}-${crypto.randomBytes(3).toString('hex')}`;

    const createRes = await timedFetch(metrics, 'order_create', `${cfg.baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Sim Item', qty: 1, price: 250 }],
        delivery: {
          lat: cfg.lat + (Math.random() - 0.5) * 0.03,
          lng: cfg.lng + (Math.random() - 0.5) * 0.03,
        },
      }),
    });
    if (!createRes.ok) return;

    const order = createRes.body;
    thisRunOrderIds.push(order.id);
    thisRunOrderSet.add(order.id);
    restaurantByOrder.set(order.id, restaurant);

    const rawWebhook = JSON.stringify({
      event_id: `sim-pay-${order.id}`,
      order_id: order.id,
      amount: order.total,
    });
    const sig = signWebhookPayload(rawWebhook, webhookSecret);
    const payRes = await timedFetch(metrics, 'payment_webhook', `${cfg.baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
      body: rawWebhook,
    });
    if (!payRes.ok) return;

    const accRes = await timedFetch(
      metrics,
      'order_accept',
      `${cfg.baseUrl}/api/orders/${order.id}/status`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      },
    );
    if (!accRes.ok) return;

    const readyRes = await timedFetch(
      metrics,
      'order_ready',
      `${cfg.baseUrl}/api/orders/${order.id}/status`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'READY' }),
      },
    );
    if (readyRes.ok) {
      readyAtByOrder.set(order.id, performance.now());
    }
  };

  if (spacingMs > 0) {
    const tasks = [];
    for (let i = 0; i < cfg.orders; i += 1) {
      tasks.push(processOrder(i));
      await sleep(spacingMs);
    }
    await Promise.all(tasks);
  } else {
    for (let i = 0; i < cfg.orders; i += 20) {
      const batch = [];
      for (let j = i; j < Math.min(i + 20, cfg.orders); j += 1) batch.push(processOrder(j));
      await Promise.all(batch);
    }
  }

  console.log(
    `All ${thisRunOrderIds.length} orders submitted; keeping riders pinging/polling until all are DELIVERED or CANCELLED (cap: ${cfg.settleSeconds}s)...`,
  );

  const settleDeadline = Date.now() + cfg.settleSeconds * 1000;
  while (Date.now() < settleDeadline && terminalOrders.size < thisRunOrderIds.length) {
    await sleep(2_000);
  }

  stopBackground = true;
  await Promise.allSettled([pingLoop, acceptLoop, ...deliveryTasks]);

  // 5. Fetch final status strictly for THIS run's orders
  const statusCounts = {};
  const stranded = [];
  for (let i = 0; i < thisRunOrderIds.length; i += 20) {
    const batch = thisRunOrderIds.slice(i, i + 20);
    await Promise.all(
      batch.map(async (orderId) => {
        const rest = restaurantByOrder.get(orderId);
        const res = await fetch(`${cfg.baseUrl}/api/orders/${orderId}`, {
          headers: { Authorization: `Bearer ${rest.token}` },
        });
        if (!res.ok) {
          statusCounts.FETCH_ERROR = (statusCounts.FETCH_ERROR || 0) + 1;
          return;
        }
        const order = await res.json();
        statusCounts[order.status] = (statusCounts[order.status] || 0) + 1;
        if (order.status === 'READY' && !order.rider_id) {
          stranded.push(orderId);
        }
      }),
    );
  }

  // 6. Verify invariants strictly for THIS run
  const violations = [];
  if (stranded.length > 0) {
    violations.push(`Stranded READY orders with no rider (this run): ${stranded.length}`);
  }
  if (maxActiveOrdersPerRider > cfg.riderCapacity) {
    violations.push(
      `Rider exceeded capacity during run: maxActive=${maxActiveOrdersPerRider} > capacity=${cfg.riderCapacity}`,
    );
  }

  const readyToOfferValues = [...firstOfferMsByOrder.values()];
  const readyToFirstOffer = {
    count: readyToOfferValues.length,
    p50Ms: percentile(readyToOfferValues, 50),
    p95Ms: percentile(readyToOfferValues, 95),
    maxMs: readyToOfferValues.length ? Math.round(Math.max(...readyToOfferValues)) : 0,
  };

  let dbSummary = null;
  if (process.env.DATABASE_URL && thisRunOrderIds.length > 0) {
    const { createPool } = require('../src/db/pool');
    const pool = createPool(process.env.DATABASE_URL);
    try {
      const dupRes = await pool.query(
        `SELECT order_id, COUNT(*)::int AS cnt
         FROM offers
         WHERE status = 'accepted'
           AND order_id = ANY($1::uuid[])
         GROUP BY order_id
         HAVING COUNT(*) > 1`,
        [thisRunOrderIds],
      );
      if (dupRes.rowCount > 0) {
        violations.push(`Orders with >1 accepted rider offer (this run): ${dupRes.rowCount}`);
      }

      const overCapRes = await pool.query(
        `SELECT id, load, capacity
         FROM riders
         WHERE id = ANY($1::uuid[])
           AND (load < 0 OR load > capacity)`,
        [riderIds],
      );
      if (overCapRes.rowCount > 0) {
        violations.push(`Riders violating capacity invariant (this run): ${overCapRes.rowCount}`);
      }

      dbSummary = {
        double_assignments_this_run: dupRes.rowCount,
        capacity_violations_this_run: overCapRes.rowCount,
      };
    } finally {
      await pool.end();
    }
  }

  console.log('\n=== Simulation Metrics ===');
  console.table(metrics.summary());
  console.log(`Orders created (this run): ${thisRunOrderIds.length}`);
  console.log(`Orders by final status (this run): ${JSON.stringify(statusCounts)}`);
  console.log(`Stranded orders (this run, READY with no rider): ${stranded.length}`);
  console.log(`READY -> first offer latency: ${JSON.stringify(readyToFirstOffer)}`);
  console.log(`Max active orders per rider (this run): ${maxActiveOrdersPerRider} (capacity: ${cfg.riderCapacity})`);
  console.log(`Ignored offers (forced timeouts, this run): ${ignoredOffers.size}`);
  console.log(`Accepted offers recorded (this run): ${acceptedOrdersByOffer.size}`);
  if (dbSummary) {
    console.log('\n=== Scoped Database Checks ===');
    console.log(JSON.stringify(dbSummary, null, 2));
  }

  if (violations.length > 0) {
    console.error('\n=== INVARIANT VIOLATIONS ===');
    for (const v of violations) console.error(`- ${v}`);
    process.exitCode = 1;
    return;
  }

  console.log('\nAll invariants passed.');
}

main().catch((err) => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
