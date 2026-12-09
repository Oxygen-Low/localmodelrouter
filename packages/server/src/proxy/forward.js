'use strict';

const { HOST_BACKEND_PATH, BEARER_PREFIX } = require('@lmr/shared');
const { parseSSE } = require('@lmr/shared');

/**
 * Error carrying an upstream HTTP status so callers can map it to the right
 * response shape.
 */
class UpstreamError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * Forward an OpenAI chat request to a host's backend and stream the SSE
 * response back, invoking `onChunk(chunk)` for each parsed completion chunk.
 *
 * The server never buffers a full response; everything is pass-through.
 * Returns the accumulated usage once the stream ends.
 *
 * @param {object} host        { host, port, tokenHash }
 * @param {string} token       the host's API token (Bearer)
 * @param {object} request     OpenAI Chat Completions body
 * @param {object} opts
 * @param {(chunk: object) => void} [opts.onChunk]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ usage: { prompt_tokens, completion_tokens } }>}
 */
async function forwardToHost(host, token, request, opts = {}) {
  const url = `http://${host.host}:${host.port}${HOST_BACKEND_PATH}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${BEARER_PREFIX}${token}`,
      },
      body: JSON.stringify(request),
      signal: opts.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new UpstreamError(502, `host unreachable at ${url}: ${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new UpstreamError(res.status, `host returned ${res.status}`, text);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = { buffer: '' };
  const usage = { prompt_tokens: 0, completion_tokens: 0 };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    state.buffer += decoder.decode(value, { stream: true });
    const { events, buffer } = parseSSE('', state);
    state.buffer = buffer;

    for (const ev of events) {
      if (ev.data === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (chunk.usage) {
        // Use the most recent usage value rather than summing across chunks.
        // OpenAI-compatible hosts typically include usage only on the final
        // chunk, but some emit it on every chunk as a running total; taking
        // the last value yields the correct total in both cases.
        usage.prompt_tokens = chunk.usage.prompt_tokens || 0;
        usage.completion_tokens = chunk.usage.completion_tokens || 0;
      }
      if (opts.onChunk) opts.onChunk(chunk);
    }
  }

  return { usage };
}

module.exports = { forwardToHost, UpstreamError };
