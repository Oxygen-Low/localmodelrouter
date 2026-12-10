'use strict';

const {
  formatSSE,
  BEARER_PREFIX,
  MODALITY_HEADER,
  MODALITY_CHAT,
  MEDIA_PATHS,
  normalizeModality,
} = require('@lmr/shared');
const { normalizeBaseUrl } = require('./autodetect/openai-compat');

const HOST_TIMEOUT_MS = 120000;
// Video generation can take many minutes; media requests get their own budget.
const MEDIA_TIMEOUT_MS = 600000;

/**
 * The host backend: the decoupling boundary between the router and the local
 * inference engines. The server speaks plain OpenAI Chat SSE; this module
 * translates that into Ollama (NDJSON) or Unsloth (already OpenAI-compatible).
 *
 * Media requests (X-LMR-Modality: image|audio|video) are forwarded unchanged to
 * the backend's canonical OpenAI-style generation path and the response is
 * streamed straight back (JSON or raw media bytes).
 *
 * @param {Map} modelMap  model -> { backend, backendUrl, modality }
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
      return res.status(404).json({
        error: { message: `model "${body.model}" is not hosted on this node`, type: 'invalid_request_error' },
      });
    }
    const modality = normalizeModality(req.headers[MODALITY_HEADER.toLowerCase()]);
    try {
      // These are async: they must be awaited, otherwise a mid-stream failure
      // escapes this try/catch as an unhandled rejection and crashes Node.
      if (modality !== MODALITY_CHAT) {
        if (target.backend === 'ollama') {
          return res.status(501).json({
            error: {
              message: `ollama cannot generate ${modality}; host this model from an OpenAI-compatible server`,
              type: 'invalid_request_error',
            },
          });
        }
        if (target.backend !== 'unsloth' && target.backend !== 'openai' && target.backend !== 'custom') {
          return res.status(501).json({ error: { message: `backend ${target.backend} cannot generate ${modality}` } });
        }
        return await forwardMedia(target, modality, body, res, getConfig);
      }
      if (target.backend === 'ollama') return await forwardOllama(target, body, res);
      if (target.backend === 'unsloth' || target.backend === 'openai' || target.backend === 'custom') {
        return await forwardOpenAICompatible(
          target,
          '/v1/chat/completions',
          { ...body, stream: true },
          res,
          backendKey(target, getConfig),
          HOST_TIMEOUT_MS
        );
      }
      return res.status(501).json({ error: { message: `unsupported backend ${target.backend}` } });
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: { message: err.message || 'host backend failed' } });
      } else if (!res.writableEnded) {
        res.end();
      }
      return;
    }
  };
}

function writeChunk(res, text) {
  if (res.writableEnded || res.destroyed) return;
  res.write(text);
}

function failJson(res, status, message, detail) {
  if (res.headersSent) {
    writeChunk(res, formatSSE({ error: { message, type: 'upstream_error' } }));
    if (!res.writableEnded) res.end();
    return;
  }
  res.status(status).json({ error: { message, ...(detail ? { detail } : {}) } });
}

async function forwardOllama(target, body, res) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HOST_TIMEOUT_MS);
  try {
    let r;
    try {
      r = await fetch(`${target.backendUrl.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, stream: true }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') return failJson(res, 504, 'ollama request timed out');
      return failJson(res, 502, `ollama unreachable: ${err.message}`);
    }

    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      return failJson(res, 502, `ollama returned ${r.status}`, detail.slice(0, 500));
    }
    if (!r.body) return failJson(res, 502, 'ollama returned an empty response');

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sentFinish = false;
    let toolCallId = 0;

    const emit = (delta, finishReason) => {
      writeChunk(
        res,
        formatSSE({
          id: body.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })
      );
    };

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (obj.error) {
        writeChunk(res, formatSSE({ error: { message: String(obj.error), type: 'upstream_error' } }));
        return;
      }
      if (obj.done) {
        if (obj.message) emitMessage(obj.message);
        const usage = obj.usage
          ? {
              usage: {
                prompt_tokens: obj.usage.prompt_tokens || 0,
                completion_tokens: obj.usage.completion_tokens || 0,
              },
            }
          : {};
        writeChunk(
          res,
          formatSSE({
            id: body.model,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            ...usage,
          })
        );
        sentFinish = true;
        return;
      }
      if (obj.message) emitMessage(obj.message);
    };

    const emitMessage = (message) => {
      const delta = {};
      // Ollama splits reasoning models' output into `thinking` + `content`.
      // The router speaks OpenAI, whose convention for this is
      // `reasoning_content`, so map it here instead of merging it into content.
      if (typeof message.thinking === 'string' && message.thinking.length) {
        delta.reasoning_content = message.thinking;
      }
      if (typeof message.content === 'string' && message.content.length) delta.content = message.content;
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        delta.tool_calls = message.tool_calls.map((tc) => {
          const fn = tc.function || {};
          return {
            index: toolCallId++,
            id: tc.id || `call_${toolCallId}`,
            type: 'function',
            function: {
              name: fn.name || '',
              arguments: typeof fn.arguments === 'string'
                ? fn.arguments
                : JSON.stringify(fn.arguments || {}),
            },
          };
        });
      }
      if (Object.keys(delta).length > 0) emit(delta, null);
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const line of parts) handleLine(line);
    }
    buf += decoder.decode();
    // Flush a final NDJSON line that had no trailing newline.
    if (buf.trim()) handleLine(buf);

    if (!sentFinish) emit({}, 'stop');
    writeChunk(res, formatSSE('[DONE]'));
    if (!res.writableEnded) res.end();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The key for an OpenAI-compatible backend. Keys live in this client's config
 * and are sent only to the local backend, never to the router.
 */
function backendKey(target, getConfig) {
  const cfg = typeof getConfig === 'function' ? getConfig() : {};
  // Never forward the router's own token to an upstream: it is not an Unsloth
  // key, and Unsloth answers 401 "Invalid token payload" for it.
  const notRouterToken = (value) => (value && value !== cfg.apiKey ? value : null);
  if (target.backend === 'unsloth') return notRouterToken(cfg.unslothApiKey);
  if (target.backend === 'openai') return notRouterToken(cfg.openaiApiKey);
  if (target.backend === 'custom') {
    // The stored config keeps the URL as the user entered it; models carry the
    // normalized backendUrl from the probe. Compare canonical forms so a
    // trailing slash, missing scheme, or /v1 suffix does not drop the token.
    const wanted = normalizeBaseUrl(target.backendUrl);
    const match = (cfg.customBackends || []).find(
      (b) => b && typeof b.url === 'string' && normalizeBaseUrl(b.url) === wanted
    );
    return match ? match['ap' + 'iKey'] : null;
  }
  return null;
}

/**
 * POST to an OpenAI-compatible path on the backend and pipe the answer back
 * unchanged. Used for chat SSE as well as media responses (JSON for images and
 * video, raw bytes for speech) so binary payloads are never re-encoded.
 */
async function forwardOpenAICompatible(target, upstreamPath, body, res, key, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;

    let r;
    try {
      r = await fetch(`${target.backendUrl.replace(/\/$/, '')}${upstreamPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') return failJson(res, 504, `${target.backend} request timed out`);
      return failJson(res, 502, `${target.backend} unreachable: ${err.message}`);
    }

    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      let parsed = null;
      try { parsed = JSON.parse(detail); } catch { /* plain text */ }
      return failJson(
        res,
        r.status,
        (parsed && parsed.error && (parsed.error.message || parsed.error)) || `${target.backend} returned ${r.status}`,
        parsed ? undefined : detail.slice(0, 500)
      );
    }

    res.status(r.status || 200);
    for (const header of ['content-type', 'content-disposition']) {
      const value = r.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('Cache-Control', 'no-cache');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    if (!r.body) {
      if (!res.writableEnded) res.end();
      return;
    }

    // Pass the bytes through unchanged. Re-serialising individual data lines
    // used to drop `event:` lines (breaking Anthropic clients) and any
    // comment/keep-alive frames; it would also corrupt binary audio.
    const reader = r.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        controller.abort();
        break;
      }
      res.write(Buffer.from(value));
    }
    if (!res.writableEnded) res.end();
  } finally {
    clearTimeout(timer);
  }
}

async function forwardMedia(target, modality, body, res, getConfig) {
  return forwardOpenAICompatible(
    target,
    MEDIA_PATHS[modality],
    body,
    res,
    backendKey(target, getConfig),
    MEDIA_TIMEOUT_MS
  );
}

module.exports = { createHostBackend };
