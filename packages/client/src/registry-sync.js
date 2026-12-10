'use strict';

const { normalizeModality } = require('@lmr/shared');

/**
 * Node-owned synchronization with the router server:
 *  - registers this node (with the currently-hosted models) on startup
 *  - heartbeats every ~15s with the live model list
 *  - toggleModel() updates the local host map and re-registers
 */
class RegistrySync {
  /**
   * @param {object} opts
   * @param {import('./server-client').ServerClient} opts.serverClient
   * @param {Map} opts.modelMap  model -> { backend, backendUrl } (host backend's map)
   * @param {() => object} opts.getConfig
   * @param {(cfg) => void} opts.saveConfig
   * @param {number} [heartbeatMs]
   */
  constructor({ serverClient, modelMap, getConfig, saveConfig, heartbeatMs = 15000 }) {
    this.serverClient = serverClient;
    this.modelMap = modelMap;
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.heartbeatMs = heartbeatMs;
    this.heartbeat = null;
    this.registered = false;
  }

  currentModels() {
    return Array.from(this.modelMap.entries()).map(([model, info]) => ({ model, ...info }));
  }

  async register() {
    const cfg = this.getConfig();
    await this.serverClient.register({
      host: cfg.hostIp,
      port: cfg.hostPort,
      models: this.currentModels(),
    });
    this.registered = true;
  }

  async toggleModel(model, backend, backendUrl, on, modality = 'chat') {
    const previous = this.modelMap.get(model);
    if (on) {
      this.modelMap.set(model, { backend, backendUrl, modality: normalizeModality(modality) });
    } else {
      this.modelMap.delete(model);
    }
    // Persist the advertised model set so it survives restarts.
    this.saveConfig({ ...this.getConfig(), hostedModels: this.currentModels() });
    try {
      await this.register();
      return { ok: true };
    } catch (err) {
      // A rejected login must not leave the model looking shared. Roll the
      // selection back; transient network failures keep it for the next sync.
      if (err.status === 401 || err.status === 403 || err.status === 409) {
        if (previous) this.modelMap.set(model, previous);
        else this.modelMap.delete(model);
        this.saveConfig({ ...this.getConfig(), hostedModels: this.currentModels() });
        throw err;
      }
      console.error('[registry-sync] register failed:', err.message);
      return { ok: false, warning: err.message };
    }
  }

  start() {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(async () => {
      try {
        await this.serverClient.heartbeat(this.currentModels());
      } catch (err) {
        this.serverClient.lastError = err.message;
        // The server may have pruned our registration while we were offline
        // (or restarted with a fresh data dir); re-register on 404 instead of
        // heartbeating a record that no longer exists forever.
        if (err.status === 404) {
          try {
            await this.register();
          } catch (registerErr) {
            this.serverClient.lastError = registerErr.message;
          }
        }
      }
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  stop() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

module.exports = { RegistrySync };
