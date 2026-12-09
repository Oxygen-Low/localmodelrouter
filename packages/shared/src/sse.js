'use strict';

// Minimal Server-Sent Events helpers shared by the server and client.
//
// Both the OpenAI and Anthropic streaming protocols are SSE-shaped, so these
// helpers are reused for proxying, the host backend, and the chat UI.

/**
 * Parse an SSE data buffer into an array of event objects.
 * Each returned event has: { event (type), data (string), raw (string) }.
 * Handles partial buffers by returning only complete events, leaving any
 * trailing incomplete `data:` line buffered for the next call.
 *
 * @param {string} buffer
 * @param {{ buffer?: string }} [state] persistent state between calls
 * @returns {{ events: Array<event>, buffer: string }}
 */
function parseSSE(buffer, state = {}) {
  // Reattach any leftover partial line from the previous call.
  let text = (state.buffer || '') + buffer;
  const events = [];
  let idx;
  const lines = text.split('\n');

  // A trailing line without a final `\n\n` is incomplete; keep it for next time.
  let kept = lines.pop();

  for (const line of lines) {
    if (line === '') continue; // blank separator
    if (line.startsWith('data:')) {
      const data = line.slice(5).trimStart();
      const eventMatch = /^event:(.+)$/.exec(line);
      const event = eventMatch ? eventMatch[1].trim() : null;
      events.push({ event, data, raw: line });
    }
  }

  return { events, buffer: kept };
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
  lines.push(`data: ${data}`);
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

module.exports = { parseSSE, formatSSE, sseData };
