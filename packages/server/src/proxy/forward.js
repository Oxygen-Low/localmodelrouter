'use strict';

const { HOST_BACKEND_PATH, BEARER_PREFIX, parseSSE, flushSSE } = require('@lmr/shared');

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
 * @param {object} host        { host, port, token }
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
      // Hosts always answer with SSE so the server has one path to parse.
      body: JSON.stringify({ ...request, stream: true }),
      signal: opts.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new UpstreamError(502, `host unreachable at ${url}: ${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new UpstreamError(res.status, `host returned ${res.status}${text ? `: ${text.slice(0, 500)}` : ''}`, text);
  }
  if (!res.body) {
    throw new UpstreamError(502, 'host returned an empty response body');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = { buffer: '' };
  const usage = { prompt_tokens: 0, completion_tokens: 0 };

  const handleEvent = (ev) => {
    const data = (ev.data || '').trim();
    if (!data || data === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk && chunk.usage) {
      // Use the most recent usage value rather than summing across chunks.
      // OpenAI-compatible hosts typically include usage only on the final
      // chunk, but some emit it on every chunk as a running total; taking
      // the last value yields the correct total in both cases.
      usage.prompt_tokens = chunk.usage.prompt_tokens || 0;
      usage.completion_tokens = chunk.usage.completion_tokens || 0;
    }
    if (opts.onChunk) opts.onChunk(chunk);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    state.buffer += decoder.decode(value, { stream: true });
    const { events } = parseSSE('', state);
    for (const ev of events) handleEvent(ev);
  }
  // The stream may end without a final blank line; dispatch the last event.
  state.buffer += decoder.decode();
  for (const ev of flushSSE(state)) handleEvent(ev);

  return { usage };
}

module.exports = { forwardToHost, UpstreamError };
