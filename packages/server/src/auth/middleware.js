'use strict';

const { BEARER_PREFIX } = require('@lmr/shared');
const { verifyValue } = require('./auth');

/**
 * Build middleware bound to a store and session secret.
 *
 * `requireBearer` authenticates model access and host registration (API token
 * in the `Authorization` header). `requireSession` authenticates the web
 * dashboard (signed session cookie). `requireAuth` accepts either, for routes
 * used by both the dashboard and client nodes.
 */
function buildMiddleware(store, sessionSecret) {
  function bearerUser(req) {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith(BEARER_PREFIX)
      ? header.slice(BEARER_PREFIX.length).trim()
      : null;
    if (!token) return null;
    const user = store.getUserByToken(token);
    if (!user) return null;
    return { user, token };
  }

  function sessionUser(req) {
    const cookie = req.cookies && req.cookies.lmr_session;
    if (!cookie) return null;
    const username = verifyValue(cookie, sessionSecret);
    if (!username) return null;
    const user = store.getUserByUsername(username);
    if (!user) return null;
    return { user, token: null };
  }

  function requireBearer(req, res, next) {
    const auth = bearerUser(req);
    if (!auth) {
      const header = req.headers['authorization'] || '';
      const message = header.startsWith(BEARER_PREFIX) ? 'invalid API token' : 'missing API token';
      return res.status(401).json({ type: 'error', error: { message, type: 'invalid_request_error' } });
    }
    req.user = auth.user;
    req.token = auth.token;
    next();
  }

  function requireSession(req, res, next) {
    const cookie = req.cookies && req.cookies.lmr_session;
    if (!cookie) {
      return res.status(401).json({ type: 'error', error: { message: 'not signed in', type: 'invalid_request_error' } });
    }
    const auth = sessionUser(req);
    if (!auth) {
      return res.status(401).json({ type: 'error', error: { message: 'session expired', type: 'invalid_request_error' } });
    }
    req.user = auth.user;
    req.token = null;
    next();
  }

  function requireAuth(req, res, next) {
    const auth = bearerUser(req) || sessionUser(req);
    if (!auth) {
      return res.status(401).json({
        type: 'error',
        error: { message: 'authentication required', type: 'invalid_request_error' },
      });
    }
    req.user = auth.user;
    req.token = auth.token;
    next();
  }

  return { requireBearer, requireSession, requireAuth };
}

/**
 * Middleware for the tunnel-facing app. Only a per-user remote key is accepted:
 * dashboard session cookies and LAN API tokens are rejected on purpose, so a
 * browser session or a LAN credential can never be replayed through the tunnel.
 */
function buildRemoteMiddleware(store) {
  function requireRemoteKey(req, res, next) {
    const header = req.headers['authorization'] || '';
    const presented = header.startsWith(BEARER_PREFIX)
      ? header.slice(BEARER_PREFIX.length).trim()
      : '';
    const user = presented ? store.getUserByRemoteKey(presented) : null;
    if (!user) {
      return res.status(401).json({
        type: 'error',
        error: { message: 'invalid remote API key', type: 'invalid_request_error' },
      });
    }
    req.user = user;
    req.token = null;
    next();
  }

  return { requireRemoteKey };
}

module.exports = { buildMiddleware, buildRemoteMiddleware };
