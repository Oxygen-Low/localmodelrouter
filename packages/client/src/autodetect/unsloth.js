'use strict';

const { BACKEND_UNSLOTH, UNSLOTH_CANDIDATE_PORTS, UNSLOTH_PROBE_TIMEOUT_MS } = require('@lmr/shared');

/**
 * Detect an Unsloth (OpenAI-compatible) inference server.
 *
 * Probing is unreliable (wrong port, firewall, server not up), so this never
 * throws: it returns whatever it found, and the caller shows a manual URL
 * fallback when nothing responds.
 *
 * @param {string} [host] host to probe (defaults to localhost)
 * @param {number[]} [ports] candidate ports
 * @param {number} [timeoutMs]
 * @returns {Promise<{ models: Array, manual: boolean }>}
 */
async function probeUnsloth(host = 'localhost', ports = UNSLOTH_CANDIDATE_PORTS, timeoutMs = UNSLOTH_PROBE_TIMEOUT_MS) {
  for (const port of ports) {
    const url = `http://${host}:${port}`;
    try {
      const res = await probeUrl(url, timeoutMs);
      if (res && res.models && res.models.length) {
        return {
          models: res.models.map((m) => ({
            model: typeof m === 'string' ? m : m.id || m.name,
            backend: BACKEND_UNSLOTH,
            backendUrl: url,
          })),
          manual: false,
        };
      }
    } catch {
      /* try next port */
    }
  }
  return { models: [], manual: true };
}

async function probeUrl(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/v1/models`, { signal: controller.signal });
    if (!res.ok) throw new Error(`unsloth ${res.status}`);
    const data = await res.json();
    return { models: (data.data || []).map((m) => m.id || m.name) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Test a specific (user-provided) Unsloth URL.
 */
async function testUnslothUrl(url) {
  const res = await probeUrl(url, 3000);
  if (!res) throw new Error('unsloth not reachable');
  return {
    models: (res.models || []).map((id) => ({
      model: typeof id === 'string' ? id : id.id || id.name,
      backend: BACKEND_UNSLOTH,
      backendUrl: url,
    })),
    backendUrl: url,
    backend: BACKEND_UNSLOTH,
  };
}

module.exports = { probeUnsloth, testUnslothUrl };
