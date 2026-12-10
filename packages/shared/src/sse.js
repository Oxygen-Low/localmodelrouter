'use strict';

// Minimal Server-Sent Events helpers shared by the server and client.
//
// Both the OpenAI and Anthropic streaming protocols are SSE-shaped, so these
// helpers are reused for proxying, the host backend, and the chat UI.

/**
 * Parse an SSE data buffer into an array of event objects.
 * Each returned event has: { event (type), data (string), raw (string) }.
 *
 * Handles partial buffers by returning only complete events (terminated by a
 * blank line), leaving any trailing incomplete event buffered for the next
 * call. `state` must be reused across calls for one response.
 *
 * @param {string} chunk
 * @param {{ buffer?: string, event?: string|null, data?: string[] }} [state]
 * @returns {{ events: Array<{event: string|null, data: string, raw: string}>, buffer: string }}
 */
function parseSSE(chunk, state = {}) {
  if (!state.data) state.data = [];
  if (state.event === undefined) state.event = null;
  state.buffer = (state.buffer || '') + String(chunk || '');

  const events = [];
  let idx;
  while ((idx = state.buffer.indexOf('\n')) !== -1) {
    let line = state.buffer.slice(0, idx);
    state.buffer = state.buffer.slice(idx + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);

    if (line === '') {
      // Blank line: dispatch the event accumulated so far (if any).
      if (state.data.length > 0) {
        events.push({
          event: state.event,
          data: state.data.join('\n'),
          raw: state.data.join('\n'),
        });
      }
      state.event = null;
      state.data = [];
      continue;
    }

    if (line.startsWith(':')) continue; // comment / keep-alive

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') state.event = value;
    else if (field === 'data') state.data.push(value);
    // `id` and `retry` are irrelevant for these one-shot streams.
  }

  return { events, buffer: state.buffer };
}

/**
 * Flush any complete-but-unterminated event at end of stream. Call once after
 * the last chunk (the previous parsed `buffer` may contain a final event that
 * was not followed by a blank line).
 *
 * @param {{ buffer?: string, event?: string|null, data?: string[] }} state
 * @returns {Array<{event: string|null, data: string, raw: string}>}
 */
function flushSSE(state) {
  // Appending a blank line lets parseSSE dispatch the pending event. Any
  // leftover partial line is treated as a complete line at EOF.
  return parseSSE('\n\n', state).events;
}

/**
 * Serialize a single `data:` line into an SSE chunk.
 * @param {string|object} payload data value (objects are JSON-encoded)
 * @param {string} [event] optional event type prefix
 * @returns {string}
 */
function formatSSE(payload, event) {
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const lines = [];
  if (event) lines.push(`event: ${event}`);
  for (const line of String(data).split('\n')) lines.push(`data: ${line}`);
  return `${lines.join('\n')}\n\n`;
}

/**
 * Convenience for the common "data only" SSE line.
 * @param {string|object} payload
 * @returns {string}
 */
function sseData(payload) {
  return formatSSE(payload);
}

module.exports = { parseSSE, flushSSE, formatSSE, sseData };
