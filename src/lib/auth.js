const crypto = require('node:crypto');
const { promisify } = require('node:util');
const jwt = require('jsonwebtoken');

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;

/**
 * Hash a password with Node's built-in scrypt (no native bcrypt build issues).
 * Stored format: "<hex-salt>:<hex-derived-key>".
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, KEY_LENGTH);
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, keyHex] = storedHash.split(':');
  const expected = Buffer.from(keyHex, 'hex');
  const derived = await scrypt(password, salt, expected.length);
  // Constant-time comparison avoids timing side channels.
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}

/**
 * Sign a JWT carrying the subject user id and role.
 * `actorId` is included only for rider/restaurant entities when different from `user.id`.
 */
function signToken({ id, role }, jwtSecret, expiresIn = '1d') {
  return jwt.sign({ sub: id, role }, jwtSecret, { expiresIn });
}

function verifyToken(token, jwtSecret) {
  return jwt.verify(token, jwtSecret);
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken };
