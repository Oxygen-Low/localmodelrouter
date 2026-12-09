'use strict';

const { BEARER_PREFIX } = require('@lmr/shared');
const { verifyValue } = require('./auth');

/**
 * Build middleware bound to a store and session secret.
 *
 * `requireBearer` authenticates model access and host registration (API token
 * in the `Authorization` header). `requireSession` authenticates the web
 * dashboard (signed session cookie). The same API token works for both.
 */
function buildMiddleware(store, sessionSecret) {
  function requireBearer(req, res, next) {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith(BEARER_PREFIX)
      ? header.slice(BEARER_PREFIX.length).trim()
      : null;
    if (!token) {
      return res.status(401).json({ type: 'error', error: { message: 'missing API token', type: 'invalid_request_error' } });
    }
    const user = store.getUserByToken(token);
    if (!user) {
      return res.status(401).json({ type: 'error', error: { message: 'invalid API token', type: 'invalid_request_error' } });
    }
    req.user = user;
    req.token = token;
    next();
  }

  function requireSession(req, res, next) {
    const cookie = req.cookies && req.cookies.lmr_session;
    if (!cookie) {
      return res.status(401).json({ type: 'error', error: { message: 'not signed in', type: 'invalid_request_error' } });
    }
    const username = verifyValue(cookie, sessionSecret);
    if (!username) {
      return res.status(401).json({ type: 'error', error: { message: 'session expired', type: 'invalid_request_error' } });
    }
    const user = store.getUserByUsername(username);
    if (!user) {
      return res.status(401).json({ type: 'error', error: { message: 'unknown user', type: 'invalid_request_error' } });
    }
    req.user = user;
    req.token = null;
    next();
  }

  return { requireBearer, requireSession };
}

module.exports = { buildMiddleware };
