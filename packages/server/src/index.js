'use strict';

const path = require('path');
const { loadConfig } = require('./config');
const { createDataStore } = require('./datastore/datastore');
const { Registry } = require('./registry/registry');
const { UsageLogger } = require('./usage/logger');
const { createProxy } = require('./proxy/proxy');
const { buildMiddleware } = require('./auth/middleware');
const { createApp } = require('./app');
const { createRemoteService } = require('./remote/remote-service');
const { lanModelGate } = require('./remote/access');
const { createAutoUpdater } = require('@lmr/shared');

function main() {
  const config = loadConfig();
  const store = createDataStore(config.dataDir, { heartbeatTTL: config.heartbeatTTL });
  const registry = new Registry(store);
  const usageLogger = new UsageLogger(store);
  const proxy = createProxy({
    registry,
    usageLogger,
    proxyTimeoutMs: config.proxyTimeoutMs,
    mediaTimeoutMs: config.mediaTimeoutMs,
    // An API token only reaches the models its owner hosts; the dashboard
    // session keeps full pool access.
    allowedModels: lanModelGate(store),
  });
  const middleware = buildMiddleware(store, config.sessionSecret);
  const remote = createRemoteService({
    store,
    registry,
    dataDir: config.dataDir,
    remotePort: config.remotePort,
    cloudflaredPath: config.cloudflaredPath,
    tunnelToken: config.tunnelToken,
    publicUrl: config.remotePublicUrl,
    proxyTimeoutMs: config.proxyTimeoutMs,
    mediaTimeoutMs: config.mediaTimeoutMs,
  });

  const { app } = createApp({
    store,
    registry,
    usageLogger,
    proxy,
    middleware,
    remote,
    sessionSecret: config.sessionSecret,
    signupKey: config.signupKey,
  });

  const server = app.listen(config.port, config.hostBind, () => {
    console.log(`[server] Local Model Router listening on http://${config.hostBind === '0.0.0.0' ? '0.0.0.0' : config.hostBind}:${config.port}`);
    console.log(`[server] data dir: ${config.dataDir}`);
    console.log(`[server] signup key: ${config.signupKey}`);
    console.log('[server] share the signup key with people who may create an account (also saved in <data dir>/signup-key)');
    if (remote.status().enabled) {
      console.log(`[server] remote access is enabled (tunnel: ${remote.status().status})`);
    }
  });

  // Prune stale nodes periodically.
  const sweep = setInterval(() => {
    try {
      registry.prune();
    } catch (err) {
      console.error('[server] sweep failed:', err.message);
    }
  }, config.heartbeatTTL);
  sweep.unref();

  const shutdown = () => {
    console.log('\n[server] shutting down...');
    clearInterval(sweep);
    remote.shutdown().catch(() => {});
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Auto-update: check the remote every few minutes; on a new commit, close
  // this process, pull + reinstall, and restart a fresh copy.
  const updater = createAutoUpdater({
    scriptPath: process.argv[1] ? path.resolve(process.argv[1]) : __filename,
    onClose: (done) => {
      clearInterval(sweep);
      remote.shutdown().catch(() => {});
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => {
        if (done) done();
        else process.exit(0);
      });
    },
  });
  updater.start();

  // Resume a saved Remote Access setting (disabled by default).
  remote.resume().catch((err) => console.error('[remote] resume failed:', err.message));
}

main();
