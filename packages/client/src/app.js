'use strict';

const path = require('path');
const express = require('express');
const { sendStaticFile } = require('@lmr/shared');
const { generateNodeId } = require('./config');

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * The client process exposes one Express app on one port with three
 * namespaces:
 *   - static UI at / and /static/*
 *   - consumer /v1/* (local tools/apps point here, forwards to the server)
 *   - host backend POST /lmr/host (the server calls this to generate here)
 *   - control routes for the UI
 *
 * All state (config, serverClient, modelMap, registrySync, detected models) is
 * passed in from index.js so this file stays a thin router.
 */
function createApp({ config, saveConfig, serverClient, modelMap, registrySync, autodetect, hostBackend, consumer }) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // ---- Control -----------------------------------------------------------

  app.get('/api/config/status', (req, res) => {
    const cfg = config();
    res.json({
      status: serverClient.status,
      lastError: serverClient.lastError,
      serverIp: cfg.serverIp,
      serverPort: cfg.serverPort,
      hostIp: cfg.hostIp,
      hostPort: cfg.hostPort,
      nodeId: cfg.nodeId,
      apiKey: cfg.apiKey ? `${cfg.apiKey.slice(0, 10)}…` : null,
      username: cfg.username,
      detectedModels: autodetect.detected,
      hostedModels: registrySync.currentModels(),
    });
  });

  app.post('/api/config/server', asyncHandler(async (req, res) => {
    const { serverIp, serverPort, apiKey, username } = req.body || {};
    if (!serverIp || !apiKey) {
      return res.status(400).json({ error: { message: 'serverIp and apiKey are required' } });
    }
    const port = serverPort === undefined || serverPort === null || serverPort === ''
      ? null
      : parseInt(serverPort, 10);
    if (serverPort !== undefined && serverPort !== null && serverPort !== '' && !Number.isInteger(port)) {
      return res.status(400).json({ error: { message: 'serverPort must be a number' } });
    }

    const existing = config();
    const nextUsername = username || 'node';
    // Keep the node identity only when the same user reconfigures. Switching
    // accounts must mint a fresh nodeId: the old registration (and its token)
    // belongs to the previous user and would otherwise reject the new one.
    const keepNodeId = !!(existing.nodeId && existing.username === nextUsername);
    const nextNodeId = keepNodeId ? existing.nodeId : generateNodeId();
    const next = {
      ...existing,
      serverIp: String(serverIp).trim(),
      serverPort: port,
      apiKey,
      nodeId: nextNodeId,
      username: nextUsername,
    };

    // Validate before persisting: a bad address/token used to leave the client
    // stuck in a half-configured state after reload.
    try {
      await serverClient.login(next.username, apiKey, {
        serverIp: next.serverIp,
        serverPort: next.serverPort,
      });
    } catch (err) {
      return res.status(400).json({ error: { message: `Could not sign in to server: ${err.message}` } });
    }

    // Drop the stale registration for the previous identity (best effort).
    if (existing.nodeId && !keepNodeId) {
      try {
        await serverClient.deregister();
      } catch {
        // The server's pruner will remove it after the heartbeat TTL.
      }
    }

    saveConfig(next);

    // Kick off registration + heartbeat loop (guarded — never crash the client).
    try {
      await registrySync.register();
      registrySync.start();
    } catch (err) {
      console.error('[config/server] initial register failed:', err.message);
    }

    return res.json({ ok: true, status: serverClient.status });
  }));

  app.post('/api/logout', asyncHandler(async (req, res) => {
    registrySync.stop();
    try {
      await serverClient.deregister();
    } catch {
      // Leaving a stale host behind for the pruner is fine.
    }
    const next = {
      ...config(),
      serverIp: null,
      serverPort: null,
      apiKey: null,
      nodeId: null,
      username: null,
    };
    saveConfig(next);
    serverClient.status = 'disconnected';
    serverClient.lastError = null;
    res.json({ ok: true });
  }));

  app.post('/api/models/detected', asyncHandler(async (req, res) => {
    const cfg = config();
    const [ollama, unsloth] = await Promise.all([
      autodetect.ollama(cfg.ollamaUrl).catch(() => ({ models: [] })),
      autodetect.unsloth(cfg.hostIp).catch(() => ({ models: [], manual: true })),
    ]);
    const detected = [...ollama.models, ...unsloth.models];
    autodetect.detected = detected;
    return res.json({ detected, unslothManual: unsloth.manual });
  }));

  app.post('/api/unsloth/test-url', asyncHandler(async (req, res) => {
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ error: { message: 'url is required' } });
    try {
      const result = await autodetect.testUnslothUrl(url);
      const existing = Array.isArray(autodetect.detected) ? autodetect.detected : [];
      const merged = new Map(existing.map((m) => [m.model, m]));
      for (const m of result.models) merged.set(m.model, m);
      autodetect.detected = [...merged.values()];
      return res.json({ detected: autodetect.detected });
    } catch (err) {
      return res.status(400).json({ error: { message: err.message } });
    }
  }));

  app.post('/api/host/toggle', asyncHandler(async (req, res) => {
    const { model, backend, backendUrl, on } = req.body || {};
    if (!model || backend == null) {
      return res.status(400).json({ error: { message: 'model and backend are required' } });
    }
    if (on && !backendUrl) {
      return res.status(400).json({ error: { message: 'backendUrl is required when hosting a model' } });
    }
    await registrySync.toggleModel(model, backend, backendUrl, !!on);
    return res.json({ hostedModels: registrySync.currentModels() });
  }));

  app.get('/api/host/models', (req, res) => {
    res.json({ hostedModels: registrySync.currentModels() });
  });

  // ---- Consumer (forwards to server) -------------------------------------

  app.get('/v1/models', consumer.handleModels);
  app.post('/v1/messages', asyncHandler(consumer.handleMessages));
  app.post('/v1/chat/completions', asyncHandler(consumer.handleChatCompletions));

  // ---- Host backend (server calls this) ----------------------------------

  app.post('/lmr/host', asyncHandler((req, res) => hostBackend(req, res)));

  // ---- Static UI ---------------------------------------------------------

  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'static', 'index.html')));
  app.get('/static/*', (req, res) => {
    if (!sendStaticFile(res, path.join(__dirname, 'static'), req.params[0], 'client.js')) {
      res.status(404).json({ error: { message: 'not found' } });
    }
  });

  // ---- Error handler -----------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = Number.isInteger(err && err.status) ? err.status : 500;
    if (res.headersSent) {
      console.error('[client] error after response sent:', err && err.stack ? err.stack : err);
      return;
    }
    if (status >= 500) console.error('[client] request failed:', err && err.stack ? err.stack : err);
    res.status(status).json({ error: { message: (err && err.message) || 'internal error' } });
  });

  return app;
}

module.exports = { createApp };
