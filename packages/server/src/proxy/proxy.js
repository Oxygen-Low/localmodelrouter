'use strict';

const { sseData, formatSSE, normalizeModality, MODALITY_CHAT } = require('@lmr/shared');
const {
  anthropicRequestToOpenAI,
  openAIChunkToAnthropicEvents,
  closeAnthropicStream,
  anthropicStreamOpeners,
  aggregateOpenAIChunks,
  openAIResponseToAnthropic,
} = require('./convert');
const { forwardToHost, UpstreamError } = require('./forward');
const { createMediaProxy } = require('./media');
const { classifyUsage } = require('../usage/classify');

/**
 * Build the /v1/* proxy handlers bound to the registry, usage logger, and
 * config. The server only routes and converts; it never generates.
 */
function createProxy({ registry, usageLogger, proxyTimeoutMs, mediaTimeoutMs, allowedModels = null }) {
  const chatOpenAI = createHandler({ format: 'openai', registry, usageLogger, proxyTimeoutMs, allowedModels });
  const media = createMediaProxy({
    registry,
    usageLogger,
    mediaTimeoutMs: mediaTimeoutMs || proxyTimeoutMs,
    allowedModels,
  });
  const mediaHandlers = {
    image: media.handleImageGenerations,
    audio: media.handleAudioSpeech,
    video: media.handleVideoGenerations,
  };

  return {
    handleModels: handleModels(registry, allowedModels),
    handleMessages: createHandler({ format: 'anthropic', registry, usageLogger, proxyTimeoutMs, allowedModels }),
    handleChatCompletions: chatOpenAI,
    ...media,
    // Session-authenticated dispatcher for the dashboard's media test tab:
    // POST /api/generate/:modality with the same body the /v1 endpoint takes.
    handleGeneration: (req, res) => {
      const modality = normalizeModality(req.params && req.params.modality);
      if (modality === MODALITY_CHAT) return chatOpenAI(req, res);
      return mediaHandlers[modality](req, res);
    },
  };
}

function handleModels(registry, allowedModels) {
  return async function handler(req, res) {
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    const hosts = registry.listHosts({ onlineOnly: true });
    const seen = new Set();
    const data = [];
    for (const host of hosts) {
      for (const model of host.models || []) {
        const id = typeof model === 'string' ? model : model && model.model;
        if (!id || seen.has(id)) continue;
        if (allowed && !allowed.has(id)) continue;
        seen.add(id);
        data.push({
          id,
          object: 'model',
          created: 0,
          owned_by: 'node',
          host: `${host.host}:${host.port}`,
          modality: normalizeModality(model && model.modality),
        });
      }
    }
    res.json({ object: 'list', data });
  };
}

function createHandler({ format, registry, usageLogger, proxyTimeoutMs, allowedModels = null }) {
  return async function handler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const model = body.model;
    if (!model) {
      return sendError(res, format, 400, 'missing model');
    }
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    if (allowed && !allowed.has(model)) {
      return sendError(res, format, 403, `model "${model}" is not enabled for remote access`);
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
    // What the caller likely is (coding agent, generic tool use, chat). The
    // guess is based on the prompt and tools, so it is computed once here and
    // attached to the single usage record for this request.
    const usageGuess = classifyUsage(body);
    let logged = false;
    // Track this request as active so the dashboard can show it (with a live
    // spinner) while the host generates. Removed in the finally block.
    const activeId = usageLogger.begin({
      username: req.user.username,
      model,
      host: hostLabel,
      format,
      usage: usageGuess,
      stream: streaming,
    });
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
          usage: usageGuess,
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
          const closing = closeAnthropicStream(streamState, {
            outputTokens: (usage && usage.completion_tokens) || 0,
          });
          for (const evt of closing) writeAnthropicEvent(res, evt);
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
      usageLogger.end(activeId);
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
