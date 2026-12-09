'use strict';

const path = require('path');
const express = require('express');
const { generateNodeId } = require('./config');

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

  app.post('/api/config/server', async (req, res) => {
    const { serverIp, serverPort, apiKey, nodeId, username } = req.body || {};
    if (!serverIp || !apiKey) {
      return res.status(400).json({ error: 'serverIp and apiKey are required' });
    }
    const existing = config();
    const next = {
      ...existing,
      serverIp: String(serverIp),
      serverPort: serverPort ? parseInt(serverPort, 10) : null,
      apiKey,
      // Preserve a stable nodeId across reconfigures so the node UPDATES its
      // host registration instead of leaving a stale record behind each time.
      nodeId: existing.nodeId || generateNodeId(),
      username: username || 'node',
    };
    saveConfig(next);

    // Validate by logging in to the server.
    try {
      await serverClient.login(next.username, apiKey);
    } catch (err) {
      return res.status(400).json({ error: `Could not reach server: ${err.message}` });
    }

    // Kick off registration + heartbeat loop (guarded — never crash the client).
    try {
      await registrySync.register();
      registrySync.start();
    } catch (err) {
      console.error('[config/server] initial register failed:', err.message);
    }

    return res.json({ ok: true, status: serverClient.status });
  });

  app.post('/api/logout', async (req, res) => {
    registrySync.stop();
    const next = { ...config(), serverIp: null, serverPort: null, apiKey: null, nodeId: null, username: null };
    saveConfig(next);
    serverClient.status = 'disconnected';
    res.json({ ok: true });
  });

  app.post('/api/models/detected', async (req, res) => {
    const cfg = config();
    try {
      const [ollama, unsloth] = await Promise.all([
        autodetect.ollama(cfg.ollamaUrl).catch(() => ({ models: [] })),
        autodetect.unsloth(cfg.hostIp).catch(() => ({ models: [], manual: true })),
      ]);
      const detected = [...ollama.models, ...unsloth.models];
      autodetect.detected = detected;
      return res.json({ detected, unslothManual: unsloth.manual });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/unsloth/test-url', async (req, res) => {
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ error: 'url is required' });
    try {
      const result = await autodetect.testUnslothUrl(url);
      autodetect.detected = [...(autodetect.detected || []), ...result.models];
      return res.json({ detected: autodetect.detected });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/host/toggle', async (req, res) => {
    const { model, backend, backendUrl, on } = req.body || {};
    if (!model || backend == null) {
      return res.status(400).json({ error: 'model and backend are required' });
    }
    await registrySync.toggleModel(model, backend, backendUrl, !!on);
    return res.json({ hostedModels: registrySync.currentModels() });
  });

  app.get('/api/host/models', (req, res) => {
    res.json({ hostedModels: registrySync.currentModels() });
  });

  // ---- Consumer (forwards to server) -------------------------------------

  app.get('/v1/models', consumer.handleModels);
  app.post('/v1/messages', consumer.handleMessages);
  app.post('/v1/chat/completions', consumer.handleChatCompletions);

  // ---- Host backend (server calls this) ----------------------------------

  app.post('/lmr/host', (req, res) => hostBackend(req, res));

  // ---- Static UI ---------------------------------------------------------

  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'static', 'index.html')));
  app.get('/static/*', (req, res) => {
    res.sendFile(path.join(__dirname, 'static', req.params[0] || 'client.js'));
  });

  return app;
}

module.exports = { createApp };
