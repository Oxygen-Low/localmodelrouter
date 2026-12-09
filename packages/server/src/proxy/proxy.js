'use strict';

const { sseData } = require('@lmr/shared');
const { anthropicRequestToOpenAI, openAIChunkToAnthropicEvents, anthropicStreamOpeners } = require('./convert');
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
    const data = [];
    for (const host of hosts) {
      for (const model of host.models || []) {
        data.push({
          id: model.model,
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
    const model = req.body && req.body.model;
    if (!model) {
      return sendError(res, format, 400, 'missing model');
    }
    const host = registry.selectHostForModel(model);
    if (!host) {
      return sendError(res, format, 404, `no host is serving model "${model}"`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), proxyTimeoutMs);
    const startedAt = Date.now();

    const hostLabel = `${host.host}:${host.port}`;
    const logUsage = (status, usage, error) => {
      try {
        usageLogger.log({
          username: req.user.username,
          model,
          host: hostLabel,
          format,
          stream: true,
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

    let done = false;
    try {
      if (format === 'anthropic') {
        const openAIRequest = anthropicRequestToOpenAI(req.body);
        const openers = anthropicStreamOpeners(openAIRequest);
        res.write(sseData(openers[0]));
        for (const o of openers.slice(1)) res.write(sseData(o));

        const { usage } = await forwardToHost(host, host.token, openAIRequest, {
          signal: controller.signal,
          onChunk: (chunk) => {
            const streamState = {};
            for (const evt of openAIChunkToAnthropicEvents(chunk, streamState)) res.write(sseData(evt));
          },
        });
        done = true;
        logUsage(200, usage);
      } else {
        const { usage } = await forwardToHost(host, host.token, req.body, {
          signal: controller.signal,
          onChunk: (chunk) => res.write(sseData(chunk)),
        });
        done = true;
        logUsage(200, usage);
      }
      if (!res.writableEnded) res.write(sseData('[DONE]'));
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (err.name === 'AbortError') {
        writeSSEError(res, format, { type: 'upstream_error', message: 'generation timed out' });
        logUsage(408, { prompt_tokens: 0, completion_tokens: 0 }, 'generation timed out');
      } else {
        const status = err instanceof UpstreamError ? err.status : 502;
        writeSSEError(res, format, {
          type: 'upstream_error',
          message: (err && err.message) || 'upstream error',
        });
        logUsage(status, { prompt_tokens: 0, completion_tokens: 0 }, err.message);
      }
      if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timer);
    }
  };
}

function sendError(res, format, status, message) {
  if (format === 'anthropic') {
    res.status(status).json({ type: 'error', error: { type: 'invalid_request_error', message } });
  } else {
    res.status(status).json({ error: { message, type: 'invalid_request_error', code: null } });
  }
}

function writeSSEError(res, format, error) {
  if (res.writableEnded) return;
  if (format === 'anthropic') {
    res.write(sseData({ type: 'error', error }));
  } else {
    res.write(sseData({ error }));
  }
}

module.exports = { createProxy };
