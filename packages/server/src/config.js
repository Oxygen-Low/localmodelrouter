'use strict';

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { DEFAULT_SERVER_PORT } = require('@lmr/shared');

/**
 * Where the server keeps its state (accounts, hosts, usage, secrets).
 * Kept separate from loadConfig() so maintenance scripts (e.g. the factory
 * reset) can resolve the path without touching or recreating it.
 */
function resolveDataDir(env = process.env) {
  return env.LMR_DATA_DIR || path.join(os.homedir(), '.localmodelrouter', 'data');
}

/**
 * Server configuration, driven by environment variables with sensible
 * defaults. Secrets (the session secret and the signup key) are generated once
 * per data dir and persisted there, so they survive restarts and updates but
 * are never committed to the repository.
 */
function loadConfig(env = process.env) {
  const dataDir = resolveDataDir(env);
  fsSyncMkdir(dataDir);

  const sessionSecret = readOrCreateSecret(
    path.join(dataDir, 'session-secret'),
    () => crypto.randomBytes(48).toString('hex')
  );
  // The signup key gates account creation. It is printed in the server logs at
  // startup and can be handed to people who should be allowed to join.
  const signupKey = readOrCreateSecret(
    path.join(dataDir, 'signup-key'),
    () => `lmr_signup_${crypto.randomBytes(24).toString('base64url')}`
  );

  const port = parseInt(env.PORT, 10) || DEFAULT_SERVER_PORT;

  return {
    port,
    hostBind: env.HOST_BIND || '0.0.0.0',
    dataDir,
    sessionSecret,
    signupKey,
    heartbeatTTL: parseInt(env.HEARTBEAT_TTL, 10) || 45000,
    proxyTimeoutMs: parseInt(env.PROXY_TIMEOUT_MS, 10) || 120000,
    // Media generation (especially video) routinely outlives a chat request.
    mediaTimeoutMs: parseInt(env.MEDIA_TIMEOUT_MS, 10) || 600000,
    // Remote Access: a loopback-only listener that cloudflared tunnels out, so
    // the LAN port stays private. Default is PORT + 1 (8080 -> 8081).
    remotePort: parseInt(env.REMOTE_PORT, 10) || port + 1,
    remoteBind: '127.0.0.1',
    cloudflaredPath: env.CLOUDFLARED_PATH || 'cloudflared',
    // Named tunnel: a stable hostname configured in the Cloudflare dashboard.
    tunnelToken: env.CLOUDFLARE_TUNNEL_TOKEN || '',
    remotePublicUrl: env.REMOTE_PUBLIC_URL || '',
  };
}

function fsSyncMkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readOrCreateSecret(file, generate) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
    // Empty/whitespace-only secret file: regenerate instead of using an empty
    // key (which would make every session/signup valid).
  } catch {
    // fall through to create
  }
  const secret = generate();
  fs.writeFileSync(file, secret);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // chmod is best-effort (e.g. some Windows/network filesystems).
  }
  return secret;
}

module.exports = { loadConfig, resolveDataDir };
