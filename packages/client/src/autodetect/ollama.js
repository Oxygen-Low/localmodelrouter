'use strict';

const { BACKEND_OLLAMA } = require('@lmr/shared');

/**
 * Detect models from a local Ollama install.
 * GET {url}/api/tags -> { models: [{ name, size }] }
 *
 * @param {string} url Ollama base URL (default http://localhost:11434)
 * @param {number} [timeoutMs]
 * @returns {Promise<{ models: Array<{model: string, backend: string, backendUrl: string}> }>}
 */
async function detectOllama(url, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/api/tags`, { signal: controller.signal });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    const data = await res.json();
    const models = (data.models || []).map((m) => ({
      model: m.name,
      backend: BACKEND_OLLAMA,
      backendUrl: url,
    }));
    return { models };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { detectOllama };
