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

module.exports = { cleanRemoteModels, allowedModelsFor, MAX_MODELS, MAX_ID_LENGTH };
