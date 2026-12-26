#!/usr/bin/env node
/**
 * Manual Redis-restart recovery verification script for a live deployment.
 *
 * Usage:
 *   node scripts/live-restart-check.js https://tomato-live-63vs.onrender.com
 *
 * Env:
 *   PAYMENT_WEBHOOK_SECRET (defaults to whsec_aiopen_r2_test)
 */
const crypto = require('node:crypto');
const readline = require('node:readline');
const { signWebhookPayload } = require('../src/modules/payments/signature');

const BASE_URL = (process.argv[2] || '').replace(/\/+$/, '');
if (!BASE_URL || !/^https?:\/\//.test(BASE_URL)) {
  console.error('Usage: node scripts/live-restart-check.js <base-url>');
  process.exit(1);
}

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const results = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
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
  return { status: res.status, json };
}

function startSseListener({ url, token }) {
  const controller = new AbortController();
  const state = {
    connected: false,
    events: [],
    error: null,
  };

  const loop = (async () => {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (res.status !== 200 || !res.body) {
        state.error = `SSE HTTP ${res.status}`;
        return;
      }
      state.connected = true;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sepIndex;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          if (!block.trim() || block.trim().startsWith(':')) continue;
          let event = 'message';
          let dataStr = '';
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (dataStr) {
            try {
              state.events.push({ event, data: JSON.parse(dataStr), receivedAt: Date.now() });
            } catch (_err) {
              state.events.push({ event, data: dataStr, receivedAt: Date.now() });
            }
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        state.error = err.message;
      }
    }
  })();

  return {
    state,
    stop: async () => {
      controller.abort();
      await loop.catch(() => {});
    },
  };
}

async function main() {
  const runId = crypto.randomBytes(4).toString('hex');
  const near = { lat: 14.5 + Math.random() * 2, lng: 74.5 + Math.random() * 2 };

  console.log(`Starting live Redis-restart check against ${BASE_URL} (runId=${runId})\n`);

  // 1. Create 3 riders, 1 restaurant, 1 customer
  const actorsRes = await httpJson('POST', '/api/eval/actors', {
    body: { riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  if (actorsRes.status !== 201) {
    console.error(`Failed to create actors (HTTP ${actorsRes.status})`, actorsRes.json);
    process.exit(1);
  }
  const { riders, restaurants, customers } = actorsRes.json;
  const restaurant = restaurants[0];
  const customer = customers[0];

  // 2. Background 5-second pings for all 3 riders
  let stopPinging = false;
  const pingAll = () =>
    Promise.all(
      riders.map((r, i) =>
        httpJson('POST', `/api/riders/${r.id}/location`, {
          headers: { Authorization: `Bearer ${r.token}` },
          body: { lat: near.lat + i * 0.001, lng: near.lng + i * 0.001 },
        }).catch(() => {}),
      ),
    );
  const pingLoop = (async () => {
    while (!stopPinging) {
      await pingAll();
      await sleep(5_000);
    }
  })();

  // 3. Create, pay, accept, and move order to READY
  const createRes = await httpJson('POST', '/api/orders', {
    headers: {
      Authorization: `Bearer ${customer.token}`,
      'Idempotency-Key': `restart-chk-${runId}`,
    },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: 'Restart Test Meal', qty: 1, price: 350 }],
      delivery: { lat: near.lat + 0.02, lng: near.lng + 0.02 },
    },
  });
  if (createRes.status !== 201) {
    console.error(`Order creation failed (HTTP ${createRes.status})`, createRes.json);
    process.exit(1);
  }
  const order = createRes.json;

  const rawWebhook = JSON.stringify({
    event_id: `restart-pay-${order.id}`,
    order_id: order.id,
    amount: order.total,
  });
  const payRes = await httpJson('POST', '/api/payments/webhook', {
    headers: { 'X-Signature': signWebhookPayload(rawWebhook, WEBHOOK_SECRET) },
    body: rawWebhook,
  });
  if (payRes.status !== 200) {
    console.error(`Webhook failed (HTTP ${payRes.status})`, payRes.json);
    process.exit(1);
  }

  await httpJson('POST', `/api/orders/${order.id}/status`, {
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: { status: 'ACCEPTED' },
  });
  await httpJson('POST', `/api/orders/${order.id}/status`, {
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: { status: 'READY' },
  });

  // 4. Open SSE /track connection BEFORE the restart
  const sse = startSseListener({
    url: `${BASE_URL}/api/orders/${order.id}/track`,
    token: customer.token,
  });
  await sleep(1_500);
  console.log(`SSE opened before restart: connected=${sse.state.connected}, events=${sse.state.events.length}`);

  // 5. Wait for the first pending offer
  let firstOffer = null;
  let firstRider = null;
  const offerDeadline = Date.now() + 20_000;
  while (Date.now() < offerDeadline && !firstOffer) {
    for (const rider of riders) {
      const res = await httpJson('GET', `/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const match = res.json?.offers?.find((o) => o.order_id === order.id);
      if (match) {
        firstOffer = match;
        firstRider = rider;
        break;
      }
    }
    if (!firstOffer) await sleep(500);
  }

  if (!firstOffer) {
    record('Initial pending offer created', false, 'timed out waiting for first offer');
    stopPinging = true;
    await sse.stop();
    await pingLoop;
    process.exit(1);
  }

  console.log(`\nOrder ${order.id} offered to rider ${firstRider.id} (offer_id: ${firstOffer.offer_id})`);
  await waitForEnter('\nRESTART tomato-kv NOW, then press Enter... ');
  const postRestartAt = Date.now();
  console.log('\nContinuing pings and polling up to 90s for expiry & re-dispatch...');

  // 6. Poll up to 90s for a NEW offer (ideally on a different rider)
  let newOffer = null;
  let newRider = null;
  const recoveryDeadline = Date.now() + 90_000;
  while (Date.now() < recoveryDeadline && !newOffer) {
    for (const rider of riders) {
      const res = await httpJson('GET', `/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const match = res.json?.offers?.find(
        (o) => o.order_id === order.id && o.offer_id !== firstOffer.offer_id,
      );
      if (match) {
        newOffer = match;
        newRider = rider;
        break;
      }
    }
    if (!newOffer) await sleep(1_500);
  }

  // Verify first offer is no longer acceptable (expired)
  const lateAcceptFirst = await httpJson(
    'POST',
    `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/accept`,
    { headers: { Authorization: `Bearer ${firstRider.token}` } },
  );

  const gotNewOffer = Boolean(newOffer);
  const differentRider = Boolean(newRider && newRider.id !== firstRider.id);
  record(
    'First offer expired and order re-offered to another rider',
    lateAcceptFirst.status === 409 && gotNewOffer,
    `firstOfferAccept=${lateAcceptFirst.status}, newOffer=${newOffer?.offer_id || 'none'}, differentRider=${differentRider}`,
  );

  // 7. Accept the new offer with 200
  let acceptedNew = false;
  if (newOffer && newRider) {
    const accRes = await httpJson(
      'POST',
      `/api/riders/${newRider.id}/offers/${newOffer.offer_id}/accept`,
      { headers: { Authorization: `Bearer ${newRider.token}` } },
    );
    acceptedNew = accRes.status === 200;
    record('Accept new offer returns 200', acceptedNew, `status=${accRes.status}`);
  } else {
    record('Accept new offer returns 200', false, 'no new offer available');
  }

  // 8. Check SSE stream opened BEFORE restart receives a rider_location event AFTER restart
  let postRestartLocEvent = null;
  if (acceptedNew && newRider) {
    await httpJson('POST', `/api/riders/${newRider.id}/location`, {
      headers: { Authorization: `Bearer ${newRider.token}` },
      body: { lat: near.lat + 0.012, lng: near.lng + 0.012 },
    });
    const sseDeadline = Date.now() + 10_000;
    while (Date.now() < sseDeadline && !postRestartLocEvent) {
      postRestartLocEvent = sse.state.events.find(
        (e) => e.event === 'rider_location' && e.receivedAt >= postRestartAt,
      );
      if (!postRestartLocEvent) await sleep(300);
    }
  }

  record(
    'Pre-restart SSE /track stream receives post-restart rider_location event',
    Boolean(postRestartLocEvent),
    postRestartLocEvent
      ? `lat=${postRestartLocEvent.data?.lat}, lng=${postRestartLocEvent.data?.lng}`
      : sse.state.error || `totalEvents=${sse.state.events.length}`,
  );

  stopPinging = true;
  await sse.stop();
  await pingLoop;

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== Live Restart Check Summary: ${results.length - failed.length}/${results.length} passed ===`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('live-restart-check crashed:', err);
  process.exit(1);
});
