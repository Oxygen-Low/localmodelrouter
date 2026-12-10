'use strict';

const { loadConfig, saveConfig, detectLocalIp, localAddressFor, generateNodeId } = require('./config');
const { ServerClient } = require('./server-client');
const { RegistrySync } = require('./registry-sync');
const { createHostBackend } = require('./host-backend');
const { createConsumer } = require('./consumer');
const { createApp } = require('./app');
const { probeUnsloth, testUnslothUrl } = require('./autodetect/unsloth');
const { detectOllama } = require('./autodetect/ollama');
const { probeCustomBackends, testCustomUrl } = require('./autodetect/custom');
const path = require('path');
const { REACHABILITY_INTERVAL_MS, DEFAULT_CLIENT_PORT, createAutoUpdater, normalizeModality } = require('@lmr/shared');

function main() {
  let cfg = loadConfig();
  // Advertise an address the router can reach. Machines often have several
  // IPv4 addresses (Hyper-V, WSL, VirtualBox, VPNs), so prefer the interface
  // on the router's subnet and re-point a stale auto-detected address.
  const onServerSubnet = cfg.serverIp ? localAddressFor(cfg.serverIp) : null;
  if (!cfg.hostIp) cfg.hostIp = onServerSubnet || detectLocalIp();
  else if (onServerSubnet && onServerSubnet !== cfg.hostIp) cfg.hostIp = onServerSubnet;

  const modelMap = new Map();
  // Restore models the user chose to host in a previous run, so a restart
  // keeps advertising them instead of silently dropping out of the pool.
  for (const m of Array.isArray(cfg.hostedModels) ? cfg.hostedModels : []) {
    if (m && typeof m.model === 'string' && m.backend && m.backendUrl) {
      modelMap.set(m.model, {
        backend: m.backend,
        backendUrl: m.backendUrl,
        modality: normalizeModality(m.modality),
      });
    }
  }
  const autodetect = {
    detected: [],
    ollama: detectOllama,
    ollamaTest: (url) => detectOllama(url),
    unsloth: (cfg) => probeUnsloth({ url: cfg.unslothUrl, apiKey: cfg.unslothApiKey }),
    custom: (backends) => probeCustomBackends(backends),
    testCustomUrl,
    testUnslothUrl,
  };

  const serverClient = new ServerClient(() => cfg);
  const registrySync = new RegistrySync({
    serverClient,
    modelMap,
    getConfig: () => cfg,
    saveConfig: (next) => {
      cfg = next;
      saveConfig(cfg);
    },
  });

  const hostBackend = createHostBackend(modelMap, () => cfg);
  const consumer = createConsumer(serverClient);
  const app = createApp({
    config: () => cfg,
    saveConfig: (next) => {
      cfg = next;
      saveConfig(cfg);
    },
    serverClient,
    modelMap,
    registrySync,
    autodetect,
    hostBackend,
    consumer,
  });

  const port = cfg.hostPort || DEFAULT_CLIENT_PORT;
  cfg.hostPort = port;
  saveConfig(cfg);
  const server = app.listen(port, () => {
    console.log(`[client] Local Model Router client listening on http://localhost:${port}`);
    console.log(`[client] host backend reachable at http://${cfg.hostIp}:${port}/lmr/host`);
    if (cfg.serverIp) {
      console.log(`[client] server: http://${cfg.serverIp}${cfg.serverPort ? ':' + cfg.serverPort : ''}`);
    } else {
      console.log(`[client] no server configured; open http://localhost:${port} to connect.`);
    }

    // Reconnect using saved credentials. Previously registration/heartbeat only
    // started from the web form, so a restarted client never re-joined the pool.
    if (cfg.serverIp && cfg.apiKey) {
      registrySync.start();
      const register = () =>
        registrySync.register().catch((err) => {
          serverClient.lastError = err.message;
          if (err.status === 409) {
            // The stored nodeId is owned by a different account (e.g. the
            // config was copied or written before an account switch). Mint a
            // fresh identity and retry once instead of failing forever.
            cfg = { ...cfg, nodeId: generateNodeId() };
            saveConfig(cfg);
            return registrySync.register().catch((retryErr) => {
              serverClient.lastError = retryErr.message;
              console.error('[client] initial registration failed:', retryErr.message);
            });
          }
          console.error('[client] initial registration failed:', err.message);
          return null;
        });
      serverClient
        .checkReachable()
        .then((ok) => (ok ? register() : null));
    }
  });

  // Periodic reachability check; flips status so the UI can re-prompt.
  const reachability = setInterval(async () => {
    try {
      await serverClient.checkReachable();
    } catch (err) {
      serverClient.lastError = err.message;
    }
  }, REACHABILITY_INTERVAL_MS);
  reachability.unref();

  const shutdown = () => {
    console.log('\n[client] shutting down...');
    clearInterval(reachability);
    registrySync.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Auto-update: check the remote every few minutes; on a new commit, close
  // this process, pull + reinstall, and restart a fresh copy.
  const updater = createAutoUpdater({
    scriptPath: process.argv[1] ? path.resolve(process.argv[1]) : __filename,
    onClose: (done) => {
      clearInterval(reachability);
      registrySync.stop();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => {
        if (done) done();
        else process.exit(0);
      });
    },
  });
  updater.start();
}

main();
