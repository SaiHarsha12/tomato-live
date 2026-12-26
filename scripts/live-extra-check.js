#!/usr/bin/env node
/**
 * Extra live verification script (rate limiting + 60-second offline cutoff).
 *
 * Usage:
 *   node scripts/live-extra-check.js https://tomato-live-63vs.onrender.com
 *
 * Env:
 *   PAYMENT_WEBHOOK_SECRET (defaults to whsec_aiopen_r2_test)
 */
const crypto = require('node:crypto');
const { signWebhookPayload } = require('../src/modules/payments/signature');

const BASE_URL = (process.argv[2] || '').replace(/\/+$/, '');
if (!BASE_URL || !/^https?:\/\//.test(BASE_URL)) {
  console.error('Usage: node scripts/live-extra-check.js <base-url>');
  process.exit(1);
}

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RATE_LIMIT_REQUESTS = 800;
const RATE_LIMIT_CONCURRENCY = 40;
const WINDOW_MS = 60_000;
const OFFLINE_WAIT_MS = 65_000;
const OFFER_CHECK_WINDOW_MS = 15_000;
const OFFER_CHECK_INTERVAL_MS = 3_000;

const results = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function httpJson(method, path, { headers = {}, body } = {}) {
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (typeof body === 'string') {
      if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
      opts.body = body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const res = await fetch(`${BASE_URL}${path}`, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_err) {
    json = null;
  }
  return { status: res.status, headers: res.headers, json };
}

function isStandardErrorShape(json) {
  return Boolean(
    json &&
      typeof json === 'object' &&
      json.error &&
      typeof json.error.code === 'string' &&
      typeof json.error.message === 'string' &&
      Array.isArray(json.error.details),
  );
}

async function postSignedWebhook(payloadObj) {
  const rawBody = JSON.stringify(payloadObj);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload(rawBody, WEBHOOK_SECRET, timestamp);
  return httpJson('POST', '/api/payments/webhook', {
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signature,
    },
    body: rawBody,
  });
}

async function runPool(total, concurrency, workerFn) {
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(total, concurrency) }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= total) return;
      await workerFn(idx);
    }
  });
  await Promise.all(workers);
}

async function checkRateLimit() {
  console.log('\n--- Check 1: Rate limiting (per-user 429, user isolation, exempt paths) ---');

  // Create two separate users via eval actors (use rider tokens for cheap GET /offers)
  const actorsRes = await httpJson('POST', '/api/eval/actors', {
    body: {
      riders: 2,
      restaurants: 0,
      customers: 0,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });

  if (actorsRes.status !== 200 && actorsRes.status !== 201) {
    record('Rate limit: create test actors', false, `status=${actorsRes.status}`);
    return;
  }

  const [rider1, rider2] = actorsRes.json?.riders || [];
  if (!rider1?.token || !rider2?.token) {
    record('Rate limit: create test actors', false, 'missing rider tokens');
    return;
  }

  // Wait until the start of the next 60s bucket if we are close to the boundary,
  // so all 800 requests land inside a single fixed rate-limit window.
  const msIntoWindow = Date.now() % WINDOW_MS;
  if (msIntoWindow > 35_000) {
    const waitMs = WINDOW_MS - msIntoWindow + 500;
    console.log(`Waiting ${Math.ceil(waitMs / 1000)}s to align with start of rate-limit window...`);
    await sleep(waitMs);
  }

  const statusCounts = {};
  let first429 = null;
  let errorCount = 0;

  console.log(
    `Sending ${RATE_LIMIT_REQUESTS} requests as user1 (concurrency ${RATE_LIMIT_CONCURRENCY}) to GET /api/riders/${rider1.id}/offers...`,
  );
  const start = Date.now();
  await runPool(RATE_LIMIT_REQUESTS, RATE_LIMIT_CONCURRENCY, async () => {
    try {
      const res = await httpJson('GET', `/api/riders/${rider1.id}/offers`, {
        headers: { Authorization: `Bearer ${rider1.token}` },
      });
      statusCounts[res.status] = (statusCounts[res.status] || 0) + 1;
      if (res.status === 429 && !first429) {
        first429 = {
          json: res.json,
          retryAfter: res.headers.get('retry-after'),
        };
      }
    } catch (_err) {
      errorCount += 1;
    }
  });
  const elapsedMs = Date.now() - start;
  console.log(
    `Finished ${RATE_LIMIT_REQUESTS} requests in ${elapsedMs}ms: ${JSON.stringify(statusCounts)}${errorCount ? ` (network errors: ${errorCount})` : ''}`,
  );

  const got429 = Boolean(statusCounts[429] > 0 && first429);
  const validFormat = got429 && isStandardErrorShape(first429.json);
  const retryAfterNum = got429 ? Number(first429.retryAfter) : NaN;
  const validRetryAfter = Number.isFinite(retryAfterNum) && retryAfterNum >= 1;

  record(
    'Rate limit: user1 hits 429 with standard error format and Retry-After',
    got429 && validFormat && validRetryAfter,
    got429
      ? `429_count=${statusCounts[429]}, code=${first429.json?.error?.code}, format_ok=${validFormat}, Retry-After=${first429.retryAfter}`
      : `no 429 received; statuses=${JSON.stringify(statusCounts)}`,
  );

  // While user1 is limited, user2 must be unaffected
  const user2Res = await httpJson('GET', `/api/riders/${rider2.id}/offers`, {
    headers: { Authorization: `Bearer ${rider2.token}` },
  });
  record(
    'Rate limit: second user is unaffected',
    user2Res.status === 200,
    `status=${user2Res.status}`,
  );

  // Exempt routes must not return 429 even right after the burst
  const healthRes = await httpJson('GET', '/health');
  record(
    'Rate limit: /health is exempt',
    healthRes.status !== 429 && healthRes.status === 200,
    `status=${healthRes.status}`,
  );

  const evalRes = await httpJson('POST', '/api/eval/actors', {
    body: {
      riders: 0,
      restaurants: 0,
      customers: 0,
      near: { lat: 12.9716, lng: 77.5946 },
    },
  });
  record(
    'Rate limit: /api/eval/actors is exempt',
    evalRes.status !== 429 && (evalRes.status === 200 || evalRes.status === 201),
    `status=${evalRes.status}`,
  );

  // Send a signed webhook for a non-existent order id so no data is mutated;
  // expect 404 (not 429).
  const webhookRes = await postSignedWebhook({
    event_id: `evt_extra_check_${crypto.randomUUID()}`,
    order_id: crypto.randomUUID(),
    amount: 100,
  });
  record(
    'Rate limit: /api/payments/webhook is exempt',
    webhookRes.status !== 429 && webhookRes.status === 404,
    `status=${webhookRes.status}`,
  );
}

async function checkOfflineRider() {
  console.log('\n--- Check 2: Offline rider (silent for 65s gets no offer) ---');

  // Use an isolated coordinate far from default Bengaluru test coordinates so
  // no stray online rider interferes with dispatch.
  const near = {
    lat: 26.85 + Math.random() * 0.05,
    lng: 80.95 + Math.random() * 0.05,
  };

  const actorsRes = await httpJson('POST', '/api/eval/actors', {
    body: {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    },
  });

  if (actorsRes.status !== 200 && actorsRes.status !== 201) {
    record('Offline rider: create test actors', false, `status=${actorsRes.status}`);
    return;
  }

  const rider = actorsRes.json?.riders?.[0];
  const restaurant = actorsRes.json?.restaurants?.[0];
  const customer = actorsRes.json?.customers?.[0];
  if (!rider?.id || !rider?.token || !restaurant?.id || !restaurant?.token || !customer?.token) {
    record('Offline rider: create test actors', false, 'missing actor ids or tokens');
    return;
  }

  // Ping once right next to the restaurant
  const pingRes = await httpJson('POST', `/api/riders/${rider.id}/location`, {
    headers: { Authorization: `Bearer ${rider.token}` },
    body: { lat: near.lat, lng: near.lng },
  });
  if (pingRes.status !== 200) {
    record('Offline rider: initial location ping', false, `status=${pingRes.status}`);
    return;
  }

  console.log(
    `Rider ${rider.id} pinged once at (${near.lat.toFixed(5)}, ${near.lng.toFixed(5)}). Waiting 65 seconds...`,
  );
  await sleep(OFFLINE_WAIT_MS);

  // Create order near that rider
  const createRes = await httpJson('POST', '/api/orders', {
    headers: {
      Authorization: `Bearer ${customer.token}`,
      'Idempotency-Key': `extra-offline-${crypto.randomUUID()}`,
    },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: 'Masala Dosa', qty: 1, price: 150 }],
      delivery: { lat: near.lat + 0.005, lng: near.lng + 0.005 },
    },
  });
  if (createRes.status !== 201 && createRes.status !== 200) {
    record('Offline rider: create order', false, `status=${createRes.status}`);
    return;
  }
  const orderId = createRes.json?.id;
  const total = createRes.json?.total;

  // Pay order via signed webhook
  const payRes = await postSignedWebhook({
    event_id: `evt_offline_${crypto.randomUUID()}`,
    order_id: orderId,
    amount: total,
  });
  if (payRes.status !== 200) {
    record('Offline rider: pay order webhook', false, `status=${payRes.status}`);
    return;
  }

  // Restaurant ACCEPTED -> READY
  const acceptRes = await httpJson('POST', `/api/orders/${orderId}/status`, {
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: { status: 'ACCEPTED' },
  });
  if (acceptRes.status !== 200) {
    record('Offline rider: transition to ACCEPTED', false, `status=${acceptRes.status}`);
    return;
  }

  const readyRes = await httpJson('POST', `/api/orders/${orderId}/status`, {
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: { status: 'READY' },
  });
  if (readyRes.status !== 200) {
    record('Offline rider: transition to READY', false, `status=${readyRes.status}`);
    return;
  }

  // Poll offers for 15 seconds to give BullMQ dispatch plenty of time to run
  console.log(`Order ${orderId} is READY. Watching rider ${rider.id} offers for 15 seconds...`);
  let offered = false;
  let lastOffers = [];
  let pollError = null;
  const deadline = Date.now() + OFFER_CHECK_WINDOW_MS;

  while (Date.now() < deadline) {
    const offersRes = await httpJson('GET', `/api/riders/${rider.id}/offers`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    if (offersRes.status !== 200) {
      pollError = `status=${offersRes.status}`;
      break;
    }
    const offers = offersRes.json?.offers || [];
    lastOffers = offers;
    if (offers.length > 0) {
      offered = true;
      break;
    }
    await sleep(OFFER_CHECK_INTERVAL_MS);
  }

  if (pollError) {
    record('Offline rider: silent 65s rider receives no offer', false, `poll error ${pollError}`);
  } else {
    record(
      'Offline rider: silent 65s rider receives no offer',
      !offered,
      offered
        ? `unexpected offer received: ${JSON.stringify(lastOffers)}`
        : '0 offers received after 65s silence + 15s watch',
    );
  }
}

async function main() {
  console.log(`Running live extra checks against ${BASE_URL}`);
  await checkRateLimit();
  await checkOfflineRider();

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    console.log('Failed checks:');
    for (const f of failed) {
      console.log(`  - ${f.name}: ${f.detail}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
