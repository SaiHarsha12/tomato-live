const { Pool } = require('pg');

function createPool(databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl,
    // Keep pool size modest so free-tier Postgres connection limits are respected.
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  // Prevent unhandled error events when an idle connection drops (e.g. Neon auto-suspend/restart).
  pool.on('error', (err) => {
    console.error(JSON.stringify({ level: 'error', component: 'postgres', message: err.message }));
  });

  return pool;
}

async function pingDatabase(pool) {
  await pool.query('SELECT 1');
}

module.exports = { createPool, pingDatabase };
