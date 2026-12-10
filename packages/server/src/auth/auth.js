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
  // Format: <timestamp>.<value>.<sig>. The value (a username) may itself
  // contain dots, so split from the right: the signature is the last dot
  // segment, the timestamp is the first segment of the remainder.
  const lastDot = signed.lastIndexOf('.');
  if (lastDot === -1) return null;
  const sig = signed.slice(lastDot + 1);
  const head = signed.slice(0, lastDot);
  const firstDot = head.indexOf('.');
  if (firstDot === -1) return null;
  const timestamp = head.slice(0, firstDot);
  const value = head.slice(firstDot + 1);
  if (!/^\d+$/.test(timestamp)) return null;
  // Reject stale sessions, and timestamps unreasonably far in the future.
  const issuedAt = Number(timestamp);
  if (Date.now() - issuedAt > 30 * 24 * 60 * 60 * 1000) return null;
  if (issuedAt - Date.now() > 5 * 60 * 1000) return null;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${value}`)
    .digest('hex');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  // Guard against timingSafeEqual throwing on mismatched lengths (RangeError),
  // which would otherwise surface as a noisy 500 instead of a clean 401.
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return value;
}

module.exports = { hashPassword, verifyPassword, signValue, verifyValue };
