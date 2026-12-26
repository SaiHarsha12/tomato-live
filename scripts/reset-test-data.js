#!/usr/bin/env node
/**
 * Reset Tomato Live test data without touching schema_migrations or the seeded admin.
 *
 * Usage:
 *   node scripts/reset-test-data.js            # dry run: shows host + row counts only
 *   node scripts/reset-test-data.js --confirm  # performs Postgres deletes + scoped Redis key cleanup
 *
 * Reads DATABASE_URL and REDIS_URL (optional) from env / .env.
 * Never prints database or Redis passwords.
 */
require('dotenv').config();
const { Pool } = require('pg');
const Redis = require('ioredis');

const CONFIRMED = process.argv.includes('--confirm');
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const QUEUE_NAME = process.env.DISPATCH_QUEUE_NAME || 'order-dispatch';

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}

const dbParsed = new URL(DATABASE_URL);
console.log(`Target DATABASE host: ${dbParsed.hostname}`);
if (REDIS_URL) {
  const redisParsed = new URL(REDIS_URL);
  console.log(`Target REDIS host: ${redisParsed.hostname}:${redisParsed.port || '6379'}`);
}

const COUNT_TABLES = [
  'orders',
  'offers',
  'order_events',
  'webhook_events',
  'idempotency_keys',
  'support_delay_logs',
  'riders',
  'restaurants',
  'users',
  'schema_migrations',
];

async function getCounts(client) {
  const counts = {};
  for (const table of COUNT_TABLES) {
    const res = await client.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    counts[table] = res.rows[0].count;
  }
  const admins = await client.query("SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'");
  const evalUsers = await client.query(
    "SELECT COUNT(*)::int AS count FROM users WHERE email LIKE 'eval-%@eval.local' AND role <> 'admin'",
  );
  counts.users_admin = admins.rows[0].count;
  counts.users_eval = evalUsers.rows[0].count;
  return counts;
}

async function deleteByPattern(redis, pattern) {
  let cursor = '0';
  let deleted = 0;
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length > 0) {
      deleted += await redis.del(...keys);
    }
  } while (cursor !== '0');
  return deleted;
}

async function main() {
  const pool = new Pool({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 10_000,
  });

  try {
    const client = await pool.connect();
    try {
      const before = await getCounts(client);
      console.log('\nRow counts BEFORE:');
      console.table(before);

      if (!CONFIRMED) {
        console.log('\nDry run only. Re-run with --confirm to delete test data and app Redis keys.');
        return;
      }

      await client.query('BEGIN');
      try {
        await client.query('DELETE FROM support_delay_logs');
        await client.query('DELETE FROM webhook_events');
        await client.query('DELETE FROM idempotency_keys');
        await client.query('DELETE FROM offers');
        await client.query('DELETE FROM order_events');
        await client.query('DELETE FROM orders');

        // Delete riders, restaurants, and users created by /api/eval/actors (keeping admin & non-eval accounts).
        await client.query(
          `DELETE FROM riders
           WHERE user_id IN (
             SELECT id FROM users
             WHERE email LIKE 'eval-%@eval.local' AND role <> 'admin'
           )`,
        );
        await client.query(
          `DELETE FROM restaurants
           WHERE owner_id IN (
             SELECT id FROM users
             WHERE email LIKE 'eval-%@eval.local' AND role <> 'admin'
           )`,
        );
        await client.query(
          `DELETE FROM users
           WHERE email LIKE 'eval-%@eval.local' AND role <> 'admin'`,
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }

      const after = await getCounts(client);
      console.log('\nRow counts AFTER (schema_migrations untouched):');
      console.table(after);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }

  // Delete ONLY keys owned by Tomato Live (never FLUSHALL / FLUSHDB).
  if (REDIS_URL) {
    const redis = new Redis(REDIS_URL, { connectTimeout: 10_000, maxRetriesPerRequest: 2 });
    try {
      const directDeleted = await redis.del('riders:geo', 'riders:last_seen');
      const rlDeleted = await deleteByPattern(redis, 'rl:*');
      const bullDeleted = await deleteByPattern(redis, `bull:${QUEUE_NAME}:*`);
      console.log('\nRedis keys deleted (scoped, no FLUSHALL):', {
        geo_and_last_seen: directDeleted,
        rate_limit_keys: rlDeleted,
        bullmq_keys: bullDeleted,
      });
    } finally {
      await redis.quit().catch(() => {});
    }
  } else {
    console.log('\nREDIS_URL not set; skipped Redis key cleanup.');
  }
}

main().catch((err) => {
  console.error('reset-test-data failed:', err.message);
  process.exit(1);
});
