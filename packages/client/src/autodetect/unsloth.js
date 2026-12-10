'use strict';

const { BACKEND_UNSLOTH, UNSLOTH_CANDIDATE_PORTS, UNSLOTH_PROBE_TIMEOUT_MS } = require('@lmr/shared');

/**
 * Detect an Unsloth (OpenAI-compatible) inference server.
 *
 * Unsloth Desktop listens on 127.0.0.1:8888 by default (or the next free port),
 * and its API requires an `sk-unsloth-…` bearer token. Without a token the
 * server answers 401, so a 401 on /v1/models is treated as "Unsloth is here,
 * but an API key is needed" once we confirm the service really is Unsloth.
 *
 * Probing is unreliable (wrong port, firewall, server not up), so this never
 * throws: it returns whatever it found, and the caller shows a manual URL
 * fallback when nothing responds.
 *
 * Backwards compatible call styles:
 *   probeUnsloth({ url, apiKey, host, ports, timeoutMs })
 *   probeUnsloth(host, ports, timeoutMs)   // older signature
 *
 * @returns {Promise<{ models: Array, manual: boolean, needsKey: boolean, url: string|null }>}
 */
async function probeUnsloth(options = {}, portsArg, timeoutArg) {
  const opts = typeof options === 'string'
    ? { host: options, ports: portsArg, timeoutMs: timeoutArg }
    : options || {};
  const host = opts.host || '127.0.0.1';
  const timeoutMs = opts.timeoutMs || UNSLOTH_PROBE_TIMEOUT_MS;
  const apiKey = opts.apiKey || null;

  const targets = opts.url
    ? [normalizeBaseUrl(opts.url)]
    : candidatePorts(opts.ports).map((port) => `http://${host}:${port}`);

  const settled = await Promise.allSettled(targets.map((url) => probeTarget(url, timeoutMs, apiKey)));

  const models = [];
  const seen = new Set();
  let found = false;
  let needsKey = false;
  let needsKeyUrl = null;
  let foundUrl = null;

  for (const result of settled) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    found = true;
    foundUrl = foundUrl || result.value.url;
    if (result.value.needsKey) {
      needsKey = true;
      needsKeyUrl = needsKeyUrl || result.value.url;
      continue;
    }
    for (const m of result.value.models) {
      const key = `${result.value.url}|${m.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push({
        model: m.model,
        backend: BACKEND_UNSLOTH,
        backendUrl: result.value.url,
        ...(m.loaded === undefined ? {} : { loaded: !!m.loaded }),
      });
    }
  }

  return {
    models,
    manual: !found,
    needsKey,
    url: needsKeyUrl || foundUrl,
  };
}

function candidatePorts(ports) {
  const list = [];
  const envPort = parseInt(process.env.UNSLOTH_DESKTOP_PORT, 10);
  if (Number.isInteger(envPort) && envPort > 0) list.push(envPort);
  for (const port of ports || UNSLOTH_CANDIDATE_PORTS) {
    if (!list.includes(port)) list.push(port);
  }
  return list;
}

function normalizeBaseUrl(url) {
  let base = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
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

/**
 * Probe one base URL. Returns null when nothing Unsloth-like answers.
 */
async function probeTarget(baseUrl, timeoutMs, apiKey) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  let res;
  try {
    res = await fetchWithTimeout(`${baseUrl}/v1/models`, { headers }, timeoutMs);
  } catch {
    return null;
  }

  if (res.ok) {
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* malformed body: still a valid Unsloth endpoint, just no models */
    }
    const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    return {
      url: baseUrl,
      models: list
        .map((m) => ({
          model: typeof m === 'string' ? m : m && (m.id || m.name),
          loaded: m && typeof m === 'object' ? m.loaded : undefined,
        }))
        .filter((m) => m.model),
    };
  }

  // Unsloth requires a bearer token for its API. A 401/403 is only meaningful
  // if the service is actually Unsloth (other local servers also answer 401).
  if (res.status === 401 || res.status === 403) {
    if (await looksLikeUnsloth(baseUrl, timeoutMs)) {
      return { url: baseUrl, models: [], needsKey: true };
    }
  }
  return null;
}

async function looksLikeUnsloth(baseUrl, timeoutMs) {
  for (const path of ['/openapi.json', '/docs', '/']) {
    try {
      const res = await fetchWithTimeout(`${baseUrl}${path}`, {}, timeoutMs);
      if (!res.ok) continue;
      const text = await res.text();
      if (/unsloth/i.test(text.slice(0, 500000))) return true;
    } catch {
      /* try the next path */
    }
  }
  return false;
}

/**
 * Test a specific (user-provided) Unsloth URL.
 */
async function testUnslothUrl(url, apiKey) {
  const baseUrl = normalizeBaseUrl(url);
  const result = await probeTarget(baseUrl, 3000, apiKey || null);
  if (!result) throw new Error(`nothing answered at ${baseUrl}/v1/models`);
  if (result.needsKey) {
    throw new Error('Unsloth answered but requires an API key (Unsloth Desktop → Settings → API)');
  }
  return {
    models: result.models.map((m) => ({
      model: m.model,
      backend: BACKEND_UNSLOTH,
      backendUrl: baseUrl,
      ...(m.loaded === undefined ? {} : { loaded: !!m.loaded }),
    })),
    backendUrl: baseUrl,
    backend: BACKEND_UNSLOTH,
  };
}

module.exports = { probeUnsloth, testUnslothUrl };
