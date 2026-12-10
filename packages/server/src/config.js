'use strict';

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { DEFAULT_SERVER_PORT } = require('@lmr/shared');

/**
 * Server configuration, driven by environment variables with sensible
 * defaults. The session secret is generated once per data dir so sessions
 * survive restarts but are not committed anywhere.
 */
function loadConfig(env = process.env) {
  const dataDir = env.LMR_DATA_DIR || path.join(os.homedir(), '.localmodelrouter', 'data');
  const sessionSecretFile = path.join(dataDir, 'session-secret');
  fsSyncMkdir(dataDir);
  const sessionSecret = readOrCreateSecret(sessionSecretFile);

  return {
    port: parseInt(env.PORT, 10) || DEFAULT_SERVER_PORT,
    hostBind: env.HOST_BIND || '0.0.0.0',
    dataDir,
    sessionSecret,
    heartbeatTTL: parseInt(env.HEARTBEAT_TTL, 10) || 45000,
    proxyTimeoutMs: parseInt(env.PROXY_TIMEOUT_MS, 10) || 120000,
  };
}

function fsSyncMkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readOrCreateSecret(file) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
    // Empty/whitespace-only secret file: regenerate instead of signing all
    // sessions with an empty HMAC key.
  } catch {
    // fall through to create
  }
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // chmod is best-effort (e.g. some Windows/network filesystems).
  }
  return secret;
}

module.exports = { loadConfig };
