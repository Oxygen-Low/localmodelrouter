'use strict';

const express = require('express');
const { createProxy } = require('../proxy/proxy');
const { buildRemoteMiddleware } = require('../auth/middleware');
const { NullUsageLogger } = require('../usage/logger');
const { allowedModelsFor } = require('./access');
const { asyncHandler } = require('../app');

/**
 * The tunnel-facing Express app.
 *
 * It mounts only the model endpoints, requires a per-user remote key, filters
 * every model through that user's allow-list, and uses a NullUsageLogger so
 * remote traffic never appears in the dashboard's request log, active list, or
 * lifetime totals. No dashboard, no /api routes, no session cookies.
 */
function createRemoteApp({ store, registry, proxyTimeoutMs, mediaTimeoutMs }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const { requireRemoteKey } = buildRemoteMiddleware(store);
  const proxy = createProxy({
    registry,
    usageLogger: new NullUsageLogger(),
    proxyTimeoutMs,
    mediaTimeoutMs,
    allowedModels: (req) => allowedModelsFor(store, req.user.username),
  });

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  app.get('/v1/models', requireRemoteKey, asyncHandler(proxy.handleModels));
  app.post('/v1/messages', requireRemoteKey, asyncHandler(proxy.handleMessages));
  app.post('/v1/chat/completions', requireRemoteKey, asyncHandler(proxy.handleChatCompletions));
  app.post('/v1/images/generations', requireRemoteKey, asyncHandler(proxy.handleImageGenerations));
  app.post('/v1/audio/speech', requireRemoteKey, asyncHandler(proxy.handleAudioSpeech));
  app.post('/v1/videos/generations', requireRemoteKey, asyncHandler(proxy.handleVideoGenerations));

  app.use((req, res) => {
    res.status(404).json({ error: { message: 'not found' } });
  });

  return app;
}

module.exports = { createRemoteApp };
