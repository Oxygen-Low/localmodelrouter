'use strict';

// Bounds on a user's remote model allow-list. The list is stored in
// users.json, so it must never grow without limit from a bad request.
const MAX_MODELS = 200;
const MAX_ID_LENGTH = 200;

/** Keep only non-empty, reasonably sized, deduped model id strings. */
function cleanRemoteModels(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || id.length > MAX_ID_LENGTH || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/**
 * Set of model ids a user may call through the tunnel.
 *
 * Always returns a Set (an empty Set means "nothing allowed"), so the proxy
 * treats remote users as deny-by-default. `null` is reserved for the LAN proxy,
 * which passes no gate at all.
 */
function allowedModelsFor(store, username) {
  return new Set(store.getRemoteModels(username));
}

/**
 * Model ids hosted by this user's own client nodes, online or not. Offline
 * hosts still count as owned, so the answer does not flap as machines sleep;
 * using a model whose host is offline fails at routing with a 404.
 */
function ownedModelsFor(store, username) {
  const owned = new Set();
  if (!username) return owned;
  for (const host of store.listHosts({ onlineOnly: false })) {
    if (host.username !== username) continue;
    for (const model of host.models || []) {
      const id = typeof model === 'string' ? model : model && model.model;
      if (id) owned.add(id);
    }
  }
  return owned;
}

function intersect(a, b) {
  const out = new Set();
  for (const id of a) if (b.has(id)) out.add(id);
  return out;
}

/**
 * Gate for the LAN (/v1) proxy: an API token only reaches the models that
 * user's own nodes host. A dashboard session (`req.token` is null) is not an
 * API key and keeps the whole pool, so the Chat / Test tab can exercise any
 * model on the network.
 */
function lanModelGate(store) {
  return (req) => {
    if (!req.token) return null;
    return ownedModelsFor(store, req.user && req.user.username);
  };
}

/**
 * Gate for the tunnel proxy: owned models, optionally narrowed by the user's
 * allow-list. An empty allow-list means "not configured yet", which falls back
 * to every model the user's own nodes host, so a fresh setup is usable (and
 * `/v1/models` is not mysteriously empty). Ticking models restricts it.
 */
function remoteModelGate(store) {
  return (req) => {
    const username = req.user && req.user.username;
    const owned = ownedModelsFor(store, username);
    const allow = allowedModelsFor(store, username);
    if (allow.size === 0) return owned;
    return intersect(allow, owned);
  };
}

module.exports = {
  cleanRemoteModels,
  allowedModelsFor,
  ownedModelsFor,
  lanModelGate,
  remoteModelGate,
  MAX_MODELS,
  MAX_ID_LENGTH,
};
