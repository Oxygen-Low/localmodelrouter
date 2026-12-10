'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { sendStaticFile, normalizeModelEntry } = require('@lmr/shared');
const { hashPassword, signValue } = require('./auth/auth');

const USERNAME_RE = /^[A-Za-z0-9._@-]{1,64}$/;

/** Keep only well-formed model entries, with a known modality. */
function cleanModels(models) {
  return models.map(normalizeModelEntry).filter(Boolean);
}

/** Constant-time comparison of two secrets (hashing equalizes lengths). */
function secretsMatch(provided, expected) {
  if (typeof provided !== 'string' || !provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
const { createProxy } = require('./proxy/proxy');
const { UsageLogger } = require('./usage/logger');
const { Registry } = require('./registry/registry');
const { USAGE_LOG_LIMIT } = require('./datastore/store-json');
const { cleanRemoteModels, ownedModelsFor } = require('./remote/access');

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(raw);
    } catch {
      // Malformed percent-encoding must not crash the request pipeline.
      cookies[key] = raw;
    }
  }
  return cookies;
}

/**
 * Wrap an async route handler so any thrown/rejected error is forwarded to
 * Express' error handler instead of crashing the process (Express 4 does not
 * catch async errors automatically).
 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Shape the dashboard needs for Remote Access: tunnel state, key state, and
 * the models the caller may offer. Only models the user's own nodes host can be
 * offered, because an API key (remote or LAN) is scoped to owned models.
 */
function remoteInfo({ remote, store, registry, username }) {
  const status = remote
    ? remote.status()
    : { enabled: false, status: 'stopped', url: '', error: '', port: null };
  const owned = ownedModelsFor(store, username);
  const models = store.getRemoteModels(username);
  // Keep previously selected ids visible even if their host is offline right
  // now, so saving the list does not silently drop an unplugged machine.
  const available = new Set(owned);
  for (const id of models) available.add(id);
  const user = store.getUserByUsername(username);
  return {
    ...status,
    hasKey: !!(user && user.remoteKeyHash),
    models,
    availableModels: [...available].sort(),
    ownedModels: [...owned].sort(),
  };
}

/**
 * Wire the Express app: auth routes, registry, usage, /v1 proxy, and the
 * static dashboard. Returns { app, registry, usageLogger }.
 */
function createApp({
  store,
  registry,
  usageLogger,
  proxy,
  middleware,
  remote,
  sessionSecret,
  signupKey,
}) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use((req, res, next) => {
    req.cookies = parseCookies(req);
    next();
  });

  // ---- Auth --------------------------------------------------------------

  app.post('/api/signup', (req, res) => {
    const { username, password } = req.body || {};
    const provided = (req.body && req.body.signupKey) || req.headers['x-signup-key'];
    if (!secretsMatch(provided, signupKey)) {
      return res.status(401).json({
        error: {
          message: 'invalid or missing signup key (it is printed in the server logs)',
          type: 'invalid_request_error',
        },
      });
    }
    if (!username || typeof username !== 'string' || !USERNAME_RE.test(username.trim())) {
      return res.status(400).json({
        error: { message: 'username must be 1-64 characters: letters, digits, dot, underscore, @ or dash' },
      });
    }
    try {
      const user = store.createUser({
        username: username.trim(),
        passwordHash: password ? hashPassword(password) : null,
      });
      return res.status(201).json({ username: user.username, token: user.token, warn: 'save this token; it is shown only once' });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: { message: err.message } });
    }
  });

  app.post('/api/login', (req, res) => {
    const { username, token } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: { message: 'token is required' } });
    }
    const user = store.getUserByToken(token);
    // username is optional: clients that only know the token can omit it.
    if (!user || (username && user.username !== username)) {
      return res.status(401).json({ error: { message: 'invalid credentials' } });
    }
    const signed = signValue(user.username, sessionSecret);
    res.cookie('lmr_session', signed, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });
    return res.json({ username: user.username });
  });

  app.post('/api/logout', (req, res) => {
    res.clearCookie('lmr_session');
    return res.json({ ok: true });
  });

  app.get('/api/me', middleware.requireSession, (req, res) => {
    return res.json({ username: req.user.username });
  });

  app.post('/api/token/reset', middleware.requireSession, (req, res) => {
    const result = store.resetToken(req.user.username);
    return res.json({ username: result.username, token: result.token, warn: 'save this token; it is shown only once' });
  });

  // ---- Registry ----------------------------------------------------------

  app.post('/api/hosts', middleware.requireBearer, (req, res) => {
    const { host, port, models, nodeId } = req.body || {};
    const portNum = parseInt(port, 10);
    if (
      !host ||
      typeof host !== 'string' ||
      !Number.isInteger(portNum) ||
      portNum < 1 ||
      portNum > 65535 ||
      !Array.isArray(models)
    ) {
      return res.status(400).json({ error: { message: 'host, a valid port, and models are required' } });
    }
    const id = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : req.user.username;
    const existing = registry.getHost(id);
    if (existing && existing.username && existing.username !== req.user.username) {
      return res.status(409).json({ error: { message: 'nodeId is already registered by another user' } });
    }
    const node = {
      nodeId: id,
      username: req.user.username,
      host,
      port: portNum,
      token: req.token,
      models: cleanModels(models),
    };
    const saved = registry.registerHost(node);
    return res.json({ id: saved.id, nodeId: saved.nodeId });
  });

  app.post('/api/hosts/:id/heartbeat', middleware.requireBearer, (req, res) => {
    const existing = registry.getHost(req.params.id);
    if (!existing) return res.status(404).json({ error: { message: 'unknown host' } });
    if (existing.username && existing.username !== req.user.username) {
      return res.status(403).json({ error: { message: 'host belongs to another user' } });
    }
    const models = (req.body || {}).models;
    const saved = registry.heartbeat(req.params.id, Array.isArray(models) ? cleanModels(models) : undefined, req.token);
    if (!saved) return res.status(404).json({ error: { message: 'unknown host' } });
    return res.json({ status: 'ok' });
  });

  app.post('/api/hosts/:id/deregister', middleware.requireAuth, (req, res) => {
    const existing = registry.getHost(req.params.id);
    if (!existing) return res.json({ ok: true });
    if (existing.username && existing.username !== req.user.username) {
      return res.status(403).json({ error: { message: 'host belongs to another user' } });
    }
    registry.remove(req.params.id);
    return res.json({ ok: true });
  });

  app.get('/api/hosts', middleware.requireAuth, (req, res) => {
    // Strip credentials before returning hosts to dashboards/clients.
    const hosts = registry.listHosts({ onlineOnly: false }).map(({ token, ...safe }) => safe);
    return res.json({ hosts });
  });

  // ---- Users -------------------------------------------------------------

  // Accounts with lifetime request/token totals (dashboard Users tab).
  app.get('/api/users', middleware.requireSession, (req, res) => {
    return res.json({ users: store.listUsers() });
  });

  // ---- Remote access -----------------------------------------------------

  app.get('/api/remote', middleware.requireSession, (req, res) => {
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  });

  app.post('/api/remote/enable', middleware.requireSession, asyncHandler(async (req, res) => {
    if (!remote) return res.status(503).json({ error: { message: 'remote access is unavailable' } });
    await remote.enable();
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  }));

  app.post('/api/remote/disable', middleware.requireSession, asyncHandler(async (req, res) => {
    if (!remote) return res.status(503).json({ error: { message: 'remote access is unavailable' } });
    await remote.disable();
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  }));

  // Mint (or rotate) the caller's remote key. Shown once, like the LAN token.
  app.post('/api/remote/key', middleware.requireSession, (req, res) => {
    const minted = store.mintRemoteKey(req.user.username);
    return res.json({
      key: minted.token,
      warn: 'save this key; it is shown only once',
      remote: remoteInfo({ remote, store, registry, username: req.user.username }),
    });
  });

  app.delete('/api/remote/key', middleware.requireSession, (req, res) => {
    store.revokeRemoteKey(req.user.username);
    return res.json({
      ok: true,
      remote: remoteInfo({ remote, store, registry, username: req.user.username }),
    });
  });

  app.put('/api/remote/models', middleware.requireSession, (req, res) => {
    const models = cleanRemoteModels((req.body || {}).models);
    const saved = store.setRemoteModels(req.user.username, models);
    return res.json({
      models: saved,
      remote: remoteInfo({ remote, store, registry, username: req.user.username }),
    });
  });

  // ---- Usage -------------------------------------------------------------

  app.get('/api/usage', middleware.requireSession, (req, res) => {
    const { model, host, username, limit } = req.query;
    // At most USAGE_LOG_LIMIT rows are ever kept/returned, so this default is
    // a ceiling the store enforces regardless.
    return res.json({ logs: usageLogger.list({ model, host, username }, parseInt(limit, 10) || USAGE_LOG_LIMIT) });
  });

  // In-flight ("active") requests, so the dashboard can show what is currently
  // being generated with a live spinner. In-memory on the UsageLogger.
  app.get('/api/usage/active', middleware.requireSession, (req, res) => {
    return res.json({ active: usageLogger.listActive() });
  });

  // ---- Model proxy -------------------------------------------------------

  app.get('/v1/models', middleware.requireBearer, asyncHandler(proxy.handleModels));
  app.post('/v1/messages', middleware.requireBearer, asyncHandler(proxy.handleMessages));
  app.post('/v1/chat/completions', middleware.requireBearer, asyncHandler(proxy.handleChatCompletions));

  // Media generation (OpenAI-shaped endpoints). The host's response is
  // passed through: JSON for images/video, raw bytes for speech.
  app.post('/v1/images/generations', middleware.requireBearer, asyncHandler(proxy.handleImageGenerations));
  app.post('/v1/audio/speech', middleware.requireBearer, asyncHandler(proxy.handleAudioSpeech));
  app.post('/v1/videos/generations', middleware.requireBearer, asyncHandler(proxy.handleVideoGenerations));

  // Dashboard chat/test tab: the same OpenAI-compatible proxy, but
  // authenticated by the session cookie instead of a bearer token.
  app.post('/api/chat', middleware.requireSession, asyncHandler(proxy.handleChatCompletions));
  app.post('/api/generate/:modality', middleware.requireSession, asyncHandler(proxy.handleGeneration));

  // ---- Dashboard (static) ------------------------------------------------

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'static', 'index.html')));
  app.get('/static/*', (req, res) => {
    if (!sendStaticFile(res, path.join(__dirname, 'static'), req.params[0], 'dashboard.js')) {
      res.status(404).json({ error: { message: 'not found' } });
    }
  });

  // ---- Error handler -----------------------------------------------------

  // Catches errors from asyncHandler-wrapped routes and any unexpected throw.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err && err.status ? err.status : 500;
    if (res.headersSent) {
      console.error('[app] error after response sent:', err && err.stack ? err.stack : err);
      return;
    }
    if (status >= 500) console.error('[app] request failed:', err && err.stack ? err.stack : err);
    res.status(status).json({
      type: 'error',
      error: { type: 'upstream_error', message: (err && err.message) || 'internal error' },
    });
  });

  return { app, registry, usageLogger };
}

module.exports = { createApp, parseCookies, asyncHandler };
