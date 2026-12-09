'use strict';

const { loadConfig } = require('./config');
const { createDataStore } = require('./datastore/datastore');
const { Registry } = require('./registry/registry');
const { UsageLogger } = require('./usage/logger');
const { createProxy } = require('./proxy/proxy');
const { buildMiddleware } = require('./auth/middleware');
const { createApp } = require('./app');

function main() {
  const config = loadConfig();
  const store = createDataStore(config.dataDir, { heartbeatTTL: config.heartbeatTTL });
  const registry = new Registry(store);
  const usageLogger = new UsageLogger(store);
  const proxy = createProxy({ registry, usageLogger, proxyTimeoutMs: config.proxyTimeoutMs });
  const middleware = buildMiddleware(store, config.sessionSecret);

  const { app } = createApp({ store, registry, usageLogger, proxy, middleware, sessionSecret: config.sessionSecret });

  const server = app.listen(config.port, config.hostBind, () => {
    console.log(`[server] Local Model Router listening on http://${config.hostBind === '0.0.0.0' ? '0.0.0.0' : config.hostBind}:${config.port}`);
    console.log(`[server] data dir: ${config.dataDir}`);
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
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
