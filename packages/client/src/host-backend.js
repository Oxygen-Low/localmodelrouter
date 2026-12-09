'use strict';

const { formatSSE, BEARER_PREFIX } = require('@lmr/shared');

const HOST_TIMEOUT_MS = 120000;

/**
 * The host backend: the decoupling boundary between the router and the local
 * inference engines. The server speaks plain OpenAI Chat SSE; this module
 * translates that into Ollama (NDJSON) or Unsloth (already OpenAI-compatible).
 *
 * @param {Map} modelMap  model -> { backend, backendUrl }
 * @param {() => object} getConfig  returns current config (reads live apiKey)
 */
function createHostBackend(modelMap, getConfig) {
  return async function handler(req, res) {
    const auth = req.headers['authorization'] || '';
    const expected = `${BEARER_PREFIX}${getConfig().apiKey || ''}`;
    if (auth !== expected) {
      return res.status(401).json({ error: { message: 'invalid host token', type: 'invalid_request_error' } });
    }
    const body = req.body || {};
    const target = modelMap.get(body.model);
    if (!target) {
      return res.status(404).json({ error: { message: `model "${body.model}" is not hosted on this node`, type: 'invalid_request_error' } });
    }
    try {
      if (target.backend === 'ollama') return forwardOllama(target, body, res);
      if (target.backend === 'unsloth') return forwardUnsloth(target, body, res);
      return res.status(501).json({ error: { message: `unsupported backend ${target.backend}` } });
    } catch (err) {
      if (!res.headersSent) res.status(502).json({ error: { message: err.message } });
      else res.end();
    }
  };
}

async function forwardOllama(target, body, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HOST_TIMEOUT_MS);

  let r;
  try {
    r = await fetch(`${target.backendUrl.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') return res.end();
    if (!res.headersSent) return res.status(502).json({ error: { message: err.message } });
    return res.end();
  }

  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let sentFinish = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.done) {
        const usage = obj.usage
          ? { usage: { prompt_tokens: obj.usage.prompt_tokens || 0, completion_tokens: obj.usage.completion_tokens || 0 } }
          : undefined;
        res.write(formatSSE({ id: body.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...usage }));
        sentFinish = true;
      } else if (obj.message) {
        res.write(formatSSE({ id: body.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: obj.message.content || '' }, finish_reason: null }] }));
      }
    }
  }
  if (!sentFinish) res.write(formatSSE({ id: body.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  res.write(formatSSE('[DONE]'));
  res.end();
  clearTimeout(timer);
}

async function forwardUnsloth(target, body, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HOST_TIMEOUT_MS);

  let r;
  try {
    r = await fetch(`${target.backendUrl.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') return res.end();
    if (!res.headersSent) return res.status(502).json({ error: { message: err.message } });
    return res.end();
  }

  res.status(r.ok ? r.status : 502);
  // Unsloth proxies the model name unchanged, so pass through the SSE body.
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const line of parts) {
      if (line.startsWith('data:')) res.write(line + '\n\n');
    }
  }
  if (buf.startsWith('data:')) res.write(buf + '\n\n');
  res.end();
  clearTimeout(timer);
}

module.exports = { createHostBackend };
