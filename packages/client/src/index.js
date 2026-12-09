'use strict';

const { loadConfig, saveConfig, detectLocalIp } = require('./config');
const { ServerClient } = require('./server-client');
const { RegistrySync } = require('./registry-sync');
const { createHostBackend } = require('./host-backend');
const { createConsumer } = require('./consumer');
const { createApp } = require('./app');
const { probeUnsloth, testUnslothUrl } = require('./autodetect/unsloth');
const { detectOllama } = require('./autodetect/ollama');
const { REACHABILITY_INTERVAL_MS } = require('@lmr/shared');

function main() {
  let cfg = loadConfig();
  if (!cfg.hostIp) cfg.hostIp = detectLocalIp();

  const modelMap = new Map();
  const autodetect = {
    detected: [],
    ollama: detectOllama,
    unsloth: (host) => probeUnsloth(host),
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

  const port = cfg.hostPort || 8090;
  cfg.hostPort = port;
  saveConfig(cfg);
  const server = app.listen(port, () => {
    console.log(`[client] Local Model Router client listening on http://localhost:${port}`);
    console.log(`[client] host backend reachable at http://${cfg.hostIp}:${port}/lmr/host`);
    if (cfg.serverIp) {
      console.log(`[client] server: http://${cfg.serverIp}${cfg.serverPort ? ':' + cfg.serverPort : ''}`);
    } else {
      console.log(`[client] no server configured — open http://localhost:${port} to connect.`);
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
}

main();
