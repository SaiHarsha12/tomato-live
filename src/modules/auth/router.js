const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { hashPassword, verifyPassword, signToken } = require('../../lib/auth');

// Public registration explicitly excludes 'admin'. Admins are seeded from env vars only.
const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider']),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(128),
});

function createAuthRouter({ pool, jwtSecret, jwtExpiresIn = '1d' }) {
  const router = express.Router();

  router.post('/register', async (req, res, next) => {
    try {
      const input = registerSchema.parse(req.body);
      const passwordHash = await hashPassword(input.password);

      const client = await pool.connect();
      let user;
      try {
        await client.query('BEGIN');
        const userResult = await client.query(
          `INSERT INTO users (email, password_hash, name, role)
           VALUES ($1, $2, $3, $4)
           RETURNING id, role`,
          [input.email, passwordHash, input.name, input.role],
        );
        user = userResult.rows[0];

        if (user.role === 'rider') {
          await client.query(
            `INSERT INTO riders (user_id, capacity, load, is_available)
             VALUES ($1, 2, 0, FALSE)`,
            [user.id],
          );
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        // Postgres unique_violation (23505) on users.email
        if (err && err.code === '23505') {
          return next(new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists'));
        }
        throw err;
      } finally {
        client.release();
      }

      const token = signToken(user, jwtSecret, jwtExpiresIn);
      return res.status(201).json({
        token,
        user: { id: user.id, role: user.role },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/login', async (req, res, next) => {
    try {
      const input = loginSchema.parse(req.body);
      const result = await pool.query(
        `SELECT id, role, password_hash
         FROM users
         WHERE email = $1`,
        [input.email],
      );

      const user = result.rows[0];
      if (!user) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password'));
      }

      const valid = await verifyPassword(input.password, user.password_hash);
      if (!valid) {
        return next(new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password'));
      }

      const token = signToken({ id: user.id, role: user.role }, jwtSecret, jwtExpiresIn);
      return res.status(200).json({
        token,
        user: { id: user.id, role: user.role },
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createAuthRouter, registerSchema, loginSchema };
