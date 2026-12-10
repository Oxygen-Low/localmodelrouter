'use strict';

const { BACKEND_CUSTOM, OPENAI_COMPAT_PROBE_TIMEOUT_MS } = require('@lmr/shared');
const { probeOpenAICompatible, normalizeBaseUrl } = require('./openai-compat');

// Custom backends are explicit (the user pasted the URL), so probe each once at
// the generic OpenAI-compatible timeout. We do NOT port-probe them.
const TIMEOUT_MS = OPENAI_COMPAT_PROBE_TIMEOUT_MS;

// Probe every custom OpenAI-compatible backend and flatten to model rows.
async function probeCustomBackends(backends, timeoutMs = TIMEOUT_MS) {
  const list = Array.isArray(backends) ? backends : [];
  const models = [];
  const needsKeyByUrl = {};
  const seen = new Set();
  await Promise.all(list.map(async (entry) => {
    if (!entry || typeof entry.url !== 'string' || !entry.url.trim()) return;
    const result = await probeOpenAICompatible(entry.url, entry.apiKey || null, timeoutMs).catch(() => null);
    if (!result) return;
    if (result.needsKey) { needsKeyByUrl[result.url] = true; return; }
    for (const m of result.models) {
      const key = `${result.url}|${m.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push({ model: m.model, backend: BACKEND_CUSTOM, backendUrl: result.url });
    }
  }));
  return { models, needsKeyByUrl };
}

// Verify a single user-provided custom backend URL (+ optional key). Throws a
// human message when it is unreachable or needs a key, mirroring testUnslothUrl.
async function testCustomUrl(url, apiKey) {
  const result = await probeOpenAICompatible(url, apiKey || null, 3000);
  if (!result) throw new Error(`nothing answered at ${normalizeBaseUrl(url)}/v1/models`);
  if (result.needsKey) {
    throw new Error('That server answered but requires an API key. Enter it in the API key field.');
  }
  return {
    models: result.models.map((m) => ({ model: m.model, backend: BACKEND_CUSTOM, backendUrl: result.url })),
    backendUrl: result.url,
    backend: BACKEND_CUSTOM,
  };
}

module.exports = { probeCustomBackends, testCustomUrl };
