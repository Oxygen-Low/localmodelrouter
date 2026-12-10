'use strict';

const { MODALITY_CHAT, normalizeModality } = require('@lmr/shared');

/**
 * Registry of client host nodes and routing helpers.
 *
 * A "host" is a client machine advertising one or more models. Routing picks
 * an online host that advertises the requested model using a simple
 * round-robin counter per model (even spread; consistent-hashing is a later
 * optimization).
 *
 * A model entry may also carry a modality (chat/image/audio/video); a request
 * only goes to a host that advertises the model for that modality.
 */
class Registry {
  constructor(store) {
    this.store = store;
    this._rr = new Map(); // model -> next index for round-robin
  }

  registerHost(node) {
    return this.store.upsertHost(node);
  }

  heartbeat(nodeId, models, token) {
    return this.store.heartbeatHost(nodeId, { models, token });
  }

  deactivate(nodeId) {
    return this.store.deactivateHost(nodeId);
  }

  remove(nodeId) {
    this.store.deleteHost(nodeId);
  }

  getHost(nodeId) {
    return this.store.getHost(nodeId);
  }

  prune() {
    return this.store.pruneStale(this.store.heartbeatTTL * 2);
  }

  listHosts(options = false) {
    // Accept both listHosts(true) and listHosts({ onlineOnly: true }). Passing
    // an options object used to be treated as truthy, so callers asking for
    // offline hosts still got only online ones.
    const onlineOnly = typeof options === 'object' && options !== null ? !!options.onlineOnly : !!options;
    return this.store.listHosts({ onlineOnly });
  }

  /**
   * Pick an online host that advertises `model` for `modality`, round-robin
   * per model+modality. Entries without a modality are chat models (older
   * clients), so plain text requests keep matching them.
   * @param {string} model
   * @param {string} [modality]
   * @returns {object|null}
   */
  selectHostForModel(model, modality = MODALITY_CHAT) {
    const wanted = normalizeModality(modality);
    const hosts = this.store.listHosts({ onlineOnly: true }).filter(
      (h) => (h.models || []).some((m) => m && m.model === model && normalizeModality(m.modality) === wanted)
    );
    if (hosts.length === 0) return null;
    const key = `${wanted}:${model}`;
    const i = (this._rr.get(key) || 0) % hosts.length;
    this._rr.set(key, i + 1);
    return hosts[i];
  }
}

module.exports = { Registry };
