'use strict';

// Shared probing for OpenAI-compatible inference servers (Unsloth and any
// custom base URL a user adds). Both speak the same /v1/models contract, so
// the fetch and response parsing live here instead of being duplicated.

const { OPENAI_COMPAT_PROBE_TIMEOUT_MS } = require('@lmr/shared');

// Turn "localhost:8888", "http://host/", "https://host/v1" into "https?://host".
// Users commonly paste a base URL that already includes the API version
// (OpenAI, LM Studio, vLLM and llama.cpp docs all show it with /v1), and every
// caller here appends /v1/... itself, so drop that suffix. Otherwise the probe
// hits /v1/v1/models and finds nothing.
function normalizeBaseUrl(url) {
  let base = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  const versioned = base.match(/^(https?:\/\/[^/]+)\/v1$/i);
  if (versioned) base = versioned[1];
  return base;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Probe one OpenAI-compatible base URL. Returns null when nothing that speaks
// /v1/models answers. A 401/403 means "something is here but needs a bearer
// token", reported via needsKey so the caller decides whether to accept it:
// custom backends accept on sight (the user gave us the URL); Unsloth sniffs
// first to avoid mistaking another local server for Unsloth.
async function probeOpenAICompatible(baseUrl, apiKey, timeoutMs = OPENAI_COMPAT_PROBE_TIMEOUT_MS) {
  const url = normalizeBaseUrl(baseUrl);
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  let res;
  try {
    res = await fetchWithTimeout(`${url}/v1/models`, { headers }, timeoutMs);
  } catch {
    return null;
  }
  if (res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* malformed body: still valid, just no models */ }
    const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    return {
      url,
      needsKey: false,
      models: list
        .map((m) => ({
          model: typeof m === 'string' ? m : m && (m.id || m.name),
          // Preserve the Unsloth `loaded` flag (custom backends ignore it).
          loaded: typeof m === 'object' && m && m.loaded !== undefined ? m.loaded : undefined,
        }))
        .filter((m) => m.model),
    };
  }
  if (res.status === 401 || res.status === 403) {
    return { url, needsKey: true, models: [] };
  }
  return null;
}

module.exports = { normalizeBaseUrl, fetchWithTimeout, probeOpenAICompatible };
