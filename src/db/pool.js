const { Pool } = require('pg');

function createPool(databaseUrl) {
  return new Pool({
    connectionString: databaseUrl,
    // Keep pool size modest so free-tier Postgres connection limits are respected.
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

async function pingDatabase(pool) {
  await pool.query('SELECT 1');
}

module.exports = { createPool, pingDatabase };
