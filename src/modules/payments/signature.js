const crypto = require('node:crypto');

const MAX_TIMESTAMP_SKEW_SECONDS = 5 * 60; // 5 minutes

/**
 * Compute X-Signature header value: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
 */
function signWebhookPayload(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.`)
    .update(bodyBuf)
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

/**
 * Parse X-Signature header strictly into { timestampSec, signatureHex }.
 * Returns null if missing or malformed.
 */
function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') return null;

  const parts = header.split(',').map((part) => part.trim());
  let timestampStr = null;
  let signatureHex = null;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) return null;
    const key = part.slice(0, eqIndex);
    const value = part.slice(eqIndex + 1);
    if (key === 't') timestampStr = value;
    else if (key === 'v1') signatureHex = value;
    else return null;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) return null;
  if (!signatureHex || !/^[0-9a-f]{64}$/i.test(signatureHex)) return null;

  return {
    timestampSec: Number(timestampStr),
    signatureHex: signatureHex.toLowerCase(),
  };
}

/**
 * Verify X-Signature against raw request bytes using timing-safe comparison.
 * Returns { ok: true } or { ok: false, code, message }.
 */
function verifyWebhookSignature(rawBody, header, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'Missing or malformed X-Signature header',
    };
  }

  if (Math.abs(nowSec - parsed.timestampSec) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return {
      ok: false,
      code: 'STALE_SIGNATURE',
      message: 'Webhook signature timestamp is outside the 5-minute tolerance window',
    };
  }

  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${parsed.timestampSec}.`)
    .update(bodyBuf)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(parsed.signatureHex, 'hex');

  // timingSafeEqual prevents leaking prefix matches via response timing.
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'Webhook signature verification failed',
    };
  }

  return { ok: true, timestampSec: parsed.timestampSec };
}

module.exports = {
  MAX_TIMESTAMP_SKEW_SECONDS,
  signWebhookPayload,
  parseSignatureHeader,
  verifyWebhookSignature,
};
