'use strict';

const crypto = require('crypto');

/**
 * Password hashing via scrypt (built into Node). Tokens are handled by the
 * datastore; this module only deals with optional user passwords and the
 * session-cookie signing used for the web dashboard.
 */

function hashPassword(password) {
  if (!password) return null;
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (!password || !stored || !stored.startsWith('scrypt$')) return false;
  const [, saltHex, hashHex] = stored.split('$');
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signValue(value, secret) {
  const timestamp = Date.now();
  const payload = `${timestamp}.${value}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
  return `${payload}.${sig}`;
}

function verifyValue(signed, secret) {
  if (!signed || typeof signed !== 'string') return null;
  const parts = signed.split('.');
  if (parts.length !== 3) return null;
  const [timestamp, value, sig] = parts;
  const payload = `${timestamp}.${value}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
  // Reject if the signature is older than 30 days (stale session guard).
  if (Date.now() - Number(timestamp) > 30 * 24 * 60 * 60 * 1000) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return value;
}

module.exports = { hashPassword, verifyPassword, signValue, verifyValue };
