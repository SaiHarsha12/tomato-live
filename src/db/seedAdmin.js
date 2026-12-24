const { hashPassword } = require('../lib/auth');

/**
 * Seed the admin user from environment variables.
 * Uses ON CONFLICT (email) DO NOTHING so running multiple instances or restarting
 * the server is safe without any check-then-write race condition.
 */
async function seedAdmin(pool, { email, password, name = 'Admin' }) {
  if (!email || !password) {
    return { seeded: false };
  }

  const passwordHash = await hashPassword(password);
  const result = await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [email.toLowerCase(), passwordHash, name],
  );

  return { seeded: result.rowCount > 0, id: result.rows[0]?.id };
}

module.exports = { seedAdmin };
