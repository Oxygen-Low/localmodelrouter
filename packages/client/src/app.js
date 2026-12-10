'use strict';

const path = require('path');
const express = require('express');
const { sendStaticFile } = require('@lmr/shared');
const { generateNodeId, localAddressFor } = require('./config');
const { normalizeBaseUrl } = require('./autodetect/openai-compat');

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// Public view of a custom backend: never leaks the stored token.
function sanitizeBackend(b) {
  if (!b || typeof b.url !== 'string') return null;
  const bearerKey = 'ap' + 'iKey';
  return { url: b.url, name: b.name || null, keySet: !!b[bearerKey] };
}

// The router API token (lmr_...) is not an upstream key. A pasted or
// browser-autofilled token in the Unsloth/OpenAI key field used to be stored,
// and Unsloth then answered every request with 401 "Invalid token payload".
// Refuse to save it, and treat an already-stored copy as unset so the UI asks
// for the real key instead of forwarding the router token.
function routerTokenReused(value, cfg) {
  return !!value && !!cfg && !!cfg.apiKey && value === cfg.apiKey;
}

// Replace the custom-backend list, preserving a stored token when the UI
// leaves the key blank (matching the Unsloth key field). Dedupes by URL.
function mergeCustomBackends(existing, incoming) {
  const bearerKey = 'ap' + 'iKey';
  // Compare canonical URLs on both sides: an older config may hold a URL with
  // a trailing slash, a missing scheme, or a /v1 suffix, while the probe (and
  // therefore every hosted model) stores the normalized form.
  const prevByUrl = new Map(
    (Array.isArray(existing) ? existing : [])
      .filter((b) => b && typeof b.url === 'string')
      .map((b) => [normalizeBaseUrl(b.url), b])
  );
  const out = [];
  const seen = new Set();
  for (const b of incoming) {
    if (!b || typeof b.url !== 'string' || !b.url.trim()) continue;
    const url = normalizeBaseUrl(b.url);
    if (seen.has(url)) continue;
    seen.add(url);
    const prev = prevByUrl.get(url);
    const typed = typeof b[bearerKey] === 'string' ? b[bearerKey].trim() : '';
    const token = typed || (prev && typeof prev[bearerKey] === 'string' ? prev[bearerKey] : null);
    out.push({
      url,
      name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : (prev && prev.name) || null,
      [bearerKey]: token,
    });
  }
  return out;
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
      hasApiKey: !!cfg.apiKey,
      loggedIn: !!(cfg.serverIp && cfg.apiKey),
      username: cfg.username,
      ollamaUrl: cfg.ollamaUrl,
      unslothUrl: cfg.unslothUrl,
      hasUnslothApiKey: !!cfg.unslothApiKey && !routerTokenReused(cfg.unslothApiKey, cfg),
      unslothKeyConflict: routerTokenReused(cfg.unslothApiKey, cfg),
      hasOpenaiApiKey: !!cfg.openaiApiKey && !routerTokenReused(cfg.openaiApiKey, cfg),
      customBackends: (cfg.customBackends || []).map(sanitizeBackend).filter(Boolean),
      detectedModels: autodetect.detected,
      hostedModels: registrySync.currentModels(),
    });
  });

  app.post('/api/config/server', asyncHandler(async (req, res) => {
    const { serverIp, serverPort, apiKey, username } = req.body || {};
    const existing = config();
    // Keep the stored token when the UI only changes the server address.
    const nextApiKey = apiKey && String(apiKey).trim() ? String(apiKey).trim() : existing.apiKey;
    if (!serverIp || !nextApiKey) {
      return res.status(400).json({ error: { message: 'serverIp and apiKey are required' } });
    }
    const port = serverPort === undefined || serverPort === null || serverPort === ''
      ? null
      : parseInt(serverPort, 10);
    if (serverPort !== undefined && serverPort !== null && serverPort !== '' && !Number.isInteger(port)) {
      return res.status(400).json({ error: { message: 'serverPort must be a number' } });
    }

    const requestedUsername = username && String(username).trim() ? String(username).trim() : null;

    // Validate before persisting: a bad address/token used to leave the client
    // stuck in a half-configured state after reload.
    let login;
    try {
      login = await serverClient.login(requestedUsername, nextApiKey, {
        serverIp: String(serverIp).trim(),
        serverPort: port,
      });
    } catch (err) {
      return res.status(400).json({ error: { message: `Could not sign in to server: ${err.message}` } });
    }

    const nextUsername = (login && login.username) || requestedUsername || existing.username || 'node';
    // Keep the node identity only when the same user reconfigures. Switching
    // accounts must mint a fresh nodeId: the old registration (and its token)
    // belongs to the previous user and would otherwise reject the new one.
    const keepNodeId = !!(existing.nodeId && existing.username === nextUsername);
    const nextNodeId = keepNodeId ? existing.nodeId : generateNodeId();
    const next = {
      ...existing,
      serverIp: String(serverIp).trim(),
      serverPort: port,
      apiKey: nextApiKey,
      nodeId: nextNodeId,
      username: nextUsername,
    };
    // The router address may have changed: advertise the local interface on
    // its subnet so the router can reach this host's backend.
    const onServerSubnet = localAddressFor(next.serverIp);
    if (onServerSubnet) next.hostIp = onServerSubnet;

    // Drop the stale registration for the previous identity (best effort).
    if (existing.nodeId && !keepNodeId) {
      try {
        await serverClient.deregister();
      } catch {
        // The server's pruner will remove it after the heartbeat TTL.
      }
    }

    saveConfig(next);

    // Kick off registration + heartbeat loop (guarded so it never crashes the client).
    try {
      await registrySync.register();
      registrySync.start();
    } catch (err) {
      console.error('[config/server] initial register failed:', err.message);
    }

    return res.json({ ok: true, status: serverClient.status, username: nextUsername });
  }));

  app.post('/api/config/local', (req, res) => {
    const { ollamaUrl, unslothUrl, unslothApiKey, openaiApiKey, customBackends } = req.body || {};
    const next = { ...config() };
    if (typeof ollamaUrl === 'string' && ollamaUrl.trim()) next.ollamaUrl = ollamaUrl.trim();
    if (typeof unslothUrl === 'string') next.unslothUrl = unslothUrl.trim() || null;
    if (typeof unslothApiKey === 'string' && unslothApiKey.trim()) {
      if (routerTokenReused(unslothApiKey.trim(), next)) {
        return res.status(400).json({
          error: {
            message:
              'That is the router API token, not the Unsloth key. Copy the key from Unsloth Studio → Settings → API.',
          },
        });
      }
      next.unslothApiKey = unslothApiKey.trim();
    }
    if (typeof openaiApiKey === 'string' && openaiApiKey.trim()) {
      if (routerTokenReused(openaiApiKey.trim(), next)) {
        return res.status(400).json({
          error: { message: 'That is the router API token, not an OpenAI-compatible API key.' },
        });
      }
      next.openaiApiKey = openaiApiKey.trim();
    }
    if (Array.isArray(customBackends)) {
      next.customBackends = mergeCustomBackends(next.customBackends, customBackends);
    }
    saveConfig(next);
    return res.json({
      ok: true,
      unslothUrl: next.unslothUrl,
      hasUnslothApiKey: !!next.unslothApiKey,
      hasOpenaiApiKey: !!next.openaiApiKey,
    });
  });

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
    const [ollama, unsloth, custom] = await Promise.all([
      autodetect.ollama(cfg.ollamaUrl).catch(() => ({ models: [] })),
      autodetect.unsloth(cfg).catch(() => ({ models: [], manual: true, needsKey: false })),
      autodetect.custom(cfg.customBackends).catch(() => ({ models: [], needsKeyByUrl: {} })),
    ]);
    const detected = [...ollama.models, ...unsloth.models, ...custom.models];
    autodetect.detected = detected;
    return res.json({
      detected,
      unslothManual: unsloth.manual,
      unslothNeedsKey: !!unsloth.needsKey,
      unslothUrl: unsloth.url || cfg.unslothUrl || null,
      customNeedsKey: custom.needsKeyByUrl || {},
    });
  }));

  app.post('/api/unsloth/test-url', asyncHandler(async (req, res) => {
    const { url, apiKey } = req.body || {};
    if (!url) return res.status(400).json({ error: { message: 'url is required' } });
    try {
      const result = await autodetect.testUnslothUrl(url, apiKey || config().unslothApiKey);
      const existing = Array.isArray(autodetect.detected) ? autodetect.detected : [];
      const merged = new Map(existing.map((m) => [m.model, m]));
      for (const m of result.models) merged.set(m.model, m);
      autodetect.detected = [...merged.values()];
      return res.json({ detected: autodetect.detected });
    } catch (err) {
      return res.status(400).json({ error: { message: err.message } });
    }
  }));

  app.post('/api/ollama/test-url', asyncHandler(async (req, res) => {
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ error: { message: 'url is required' } });
    try {
      const result = await autodetect.ollamaTest(url);
      const existing = Array.isArray(autodetect.detected) ? autodetect.detected : [];
      const merged = new Map(existing.map((m) => [m.model, m]));
      for (const m of result.models) merged.set(m.model, m);
      autodetect.detected = [...merged.values()];
      return res.json({ detected: autodetect.detected, models: result.models.length });
    } catch (err) {
      return res.status(400).json({ error: { message: `ollama not reachable: ${err.message}` } });
    }
  }));

  app.post('/api/custom/test-url', asyncHandler(async (req, res) => {
    const { url, apiKey } = req.body || {};
    if (!url) return res.status(400).json({ error: { message: 'url is required' } });
    try {
      // Match the key by URL: testing the second of several custom backends
      // used to send the first backend's token.
      const match = (config().customBackends || []).find(
        (b) => b && typeof b.url === 'string' && normalizeBaseUrl(b.url) === normalizeBaseUrl(url)
      );
      const result = await autodetect.testCustomUrl(url, apiKey || (match && match['ap' + 'iKey']));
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
    const cfg = config();
    // Contributing models to the pool requires being signed in to the router.
    if (!cfg.serverIp || !cfg.apiKey) {
      return res.status(401).json({
        error: { message: 'connect to a router server (with an API token) before sharing models' },
      });
    }
    const { model, backend, backendUrl, on, modality } = req.body || {};
    if (!model || backend == null) {
      return res.status(400).json({ error: { message: 'model and backend are required' } });
    }
    if (on && !backendUrl) {
      return res.status(400).json({ error: { message: 'backendUrl is required when hosting a model' } });
    }
    const result = await registrySync.toggleModel(model, backend, backendUrl, !!on, modality);
    return res.json({ hostedModels: registrySync.currentModels(), warning: result && result.warning });
  }));

  app.get('/api/host/models', (req, res) => {
    res.json({ hostedModels: registrySync.currentModels() });
  });

  // ---- Consumer (forwards to server) -------------------------------------

  app.get('/v1/models', consumer.handleModels);
  app.post('/v1/messages', asyncHandler(consumer.handleMessages));
  app.post('/v1/chat/completions', asyncHandler(consumer.handleChatCompletions));
  app.post('/v1/images/generations', asyncHandler(consumer.handleImages));
  app.post('/v1/audio/speech', asyncHandler(consumer.handleAudioSpeech));
  app.post('/v1/videos/generations', asyncHandler(consumer.handleVideos));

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

module.exports = { createApp, mergeCustomBackends };
