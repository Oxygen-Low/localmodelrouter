'use strict';

/**
 * Registry of client host nodes and routing helpers.
 *
 * A "host" is a client machine advertising one or more models. Routing picks
 * an online host that advertises the requested model using a simple
 * round-robin counter per model (even spread; consistent-hashing is a later
 * optimization).
 */
class Registry {
  constructor(store) {
    this.store = store;
    this._rr = new Map(); // model -> next index for round-robin
  }

  registerHost(node) {
    return this.store.upsertHost(node);
  }

  heartbeat(nodeId, models) {
    return this.store.heartbeatHost(nodeId, { models });
  }

  deactivate(nodeId) {
    return this.store.deactivateHost(nodeId);
  }

  remove(nodeId) {
    this.store.deleteHost(nodeId);
  }

  prune() {
    return this.store.pruneStale(this.store.heartbeatTTL * 2);
  }

  listHosts(onlineOnly = false) {
    return this.store.listHosts({ onlineOnly });
  }

  /**
   * Pick an online host that advertises `model`, round-robin per model.
   * @param {string} model
   * @returns {object|null}
   */
  selectHostForModel(model) {
    const hosts = this.store.listHosts({ onlineOnly: true }).filter(
      (h) => (h.models || []).some((m) => m.model === model)
    );
    if (hosts.length === 0) return null;
    const i = (this._rr.get(model) || 0) % hosts.length;
    this._rr.set(model, i + 1);
    return hosts[i];
  }
}

module.exports = { Registry };
