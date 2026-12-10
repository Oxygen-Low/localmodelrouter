'use strict';

const { sseData, formatSSE } = require('@lmr/shared');
const {
  anthropicRequestToOpenAI,
  openAIChunkToAnthropicEvents,
  anthropicStreamOpeners,
  aggregateOpenAIChunks,
  openAIResponseToAnthropic,
} = require('./convert');
const { forwardToHost, UpstreamError } = require('./forward');

/**
 * Build the /v1/* proxy handlers bound to the registry, usage logger, and
 * config. The server only routes and converts — it never generates.
 */
function createProxy({ registry, usageLogger, proxyTimeoutMs }) {
  return {
    handleModels: handleModels(registry),
    handleMessages: createHandler({ format: 'anthropic', registry, usageLogger, proxyTimeoutMs }),
    handleChatCompletions: createHandler({ format: 'openai', registry, usageLogger, proxyTimeoutMs }),
  };
}

function handleModels(registry) {
  return async function handler(req, res) {
    const hosts = registry.listHosts({ onlineOnly: true });
    const seen = new Set();
    const data = [];
    for (const host of hosts) {
      for (const model of host.models || []) {
        const id = typeof model === 'string' ? model : model && model.model;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        data.push({
          id,
          object: 'model',
          created: 0,
          owned_by: 'node',
          host: `${host.host}:${host.port}`,
        });
      }
    }
    res.json({ object: 'list', data });
  };
}

function createHandler({ format, registry, usageLogger, proxyTimeoutMs }) {
  return async function handler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const model = body.model;
    if (!model) {
      return sendError(res, format, 400, 'missing model');
    }
    const host = registry.selectHostForModel(model);
    if (!host) {
      return sendError(res, format, 404, `no host is serving model "${model}"`);
    }

    // This proxy streams by default for Anthropic (documented behaviour and
    // what the built-in chat UI relies on). An explicit stream:false yields a
    // single JSON response. OpenAI follows the OpenAI convention: stream only
    // when the caller asks for it.
    const streaming = format === 'anthropic' ? body.stream !== false : body.stream === true;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, proxyTimeoutMs);
    const startedAt = Date.now();

    const hostLabel = `${host.host}:${host.port}`;
    let logged = false;
    const logUsage = (status, usage, error) => {
      if (logged) return;
      logged = true;
      try {
        usageLogger.log({
          username: req.user.username,
          model,
          host: hostLabel,
          format,
          stream: streaming,
          size: (usage && usage.completion_tokens) || 0,
          input_tokens: (usage && usage.prompt_tokens) || 0,
          duration_ms: Date.now() - startedAt,
          status,
          ...(error ? { error } : {}),
        });
      } catch {
        /* usage logging must never crash a request */
      }
    };

    // Stop talking to the host if the caller goes away mid-stream.
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      const openAIRequest = format === 'anthropic'
        ? anthropicRequestToOpenAI(body)
        : { ...body };
      openAIRequest.stream = true; // hosts always stream; see forward.js

      if (!streaming) {
        const chunks = [];
        const { usage } = await forwardToHost(host, host.token, openAIRequest, {
          signal: controller.signal,
          onChunk: (chunk) => chunks.push(chunk),
        });
        logUsage(200, usage);
        const completion = aggregateOpenAIChunks(chunks, model);
        if (format === 'anthropic') {
          res.json(openAIResponseToAnthropic(completion));
        } else {
          res.json(completion);
        }
        return;
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      if (format === 'anthropic') {
        for (const evt of anthropicStreamOpeners({ ...openAIRequest, model })) {
          writeAnthropicEvent(res, evt);
        }
        const streamState = {};
        const { usage } = await forwardToHost(host, host.token, openAIRequest, {
          signal: controller.signal,
          onChunk: (chunk) => {
            for (const evt of openAIChunkToAnthropicEvents(chunk, streamState)) {
              writeAnthropicEvent(res, evt);
            }
          },
        });
        // Ensure the client always sees a properly terminated message even if
        // the host closed the stream without a finish_reason chunk.
        if (!streamState.finished) {
          writeAnthropicEvent(res, { type: 'content_block_stop', index: 0 });
          writeAnthropicEvent(res, {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: (usage && usage.completion_tokens) || 0 },
          });
          writeAnthropicEvent(res, { type: 'message_stop' });
        }
        logUsage(200, usage);
        // Anthropic's protocol has no [DONE] sentinel; message_stop ends it.
      } else {
        const { usage } = await forwardToHost(host, host.token, openAIRequest, {
          signal: controller.signal,
          onChunk: (chunk) => {
            if (!res.writableEnded) res.write(sseData(chunk));
          },
        });
        logUsage(200, usage);
        if (!res.writableEnded) res.write(sseData('[DONE]'));
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      const status = aborted ? 408 : err instanceof UpstreamError ? err.status : 502;
      const message = aborted
        ? timedOut
          ? 'generation timed out'
          : 'client disconnected'
        : (err && err.message) || 'upstream error';
      logUsage(status, { prompt_tokens: 0, completion_tokens: 0 }, message);

      // The host rejected our stored token: this route is broken until the
      // node re-registers (its next heartbeat refreshes the token), so stop
      // handing it requests in the meantime.
      if (err instanceof UpstreamError && err.status === 401 && host.nodeId) {
        try { registry.deactivate(host.nodeId); } catch { /* best effort */ }
      }

      if (res.headersSent) {
        if (format === 'anthropic') {
          res.write(formatSSE({ type: 'error', error: { type: 'api_error', message } }, 'error'));
        } else {
          res.write(sseData({ error: { message, type: 'upstream_error' } }));
        }
        if (!res.writableEnded) res.end();
      } else {
        sendError(res, format, status, message);
      }
    } finally {
      clearTimeout(timer);
      res.removeListener('close', onClose);
    }
  };
}

function writeAnthropicEvent(res, evt) {
  if (!evt || res.writableEnded) return;
  res.write(formatSSE(evt, evt.type));
}

function sendError(res, format, status, message) {
  if (res.headersSent) return;
  if (format === 'anthropic') {
    res.status(status).json({ type: 'error', error: { type: 'invalid_request_error', message } });
  } else {
    res.status(status).json({ error: { message, type: 'invalid_request_error', code: null } });
  }
}

module.exports = { createProxy };
