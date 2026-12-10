'use strict';

const {
  BEARER_PREFIX,
  HOST_BACKEND_PATH,
  MODALITY_HEADER,
  MODALITY_IMAGE,
  MODALITY_AUDIO,
  MODALITY_VIDEO,
} = require('@lmr/shared');

/**
 * Image / audio / video generation proxy.
 *
 * These are not chat requests: the host answers with whatever its backend
 * produced (JSON for images and video, raw audio bytes for speech), so the
 * server streams the response through unchanged instead of converting it.
 * It still authenticates, routes by modality, and logs usage.
 */
function createMediaProxy({ registry, usageLogger, mediaTimeoutMs, allowedModels = null }) {
  const timeoutMs = mediaTimeoutMs || 600000;
  const handler = (modality) =>
    createMediaHandler({ modality, registry, usageLogger, timeoutMs, allowedModels });
  return {
    handleImageGenerations: handler(MODALITY_IMAGE),
    handleAudioSpeech: handler(MODALITY_AUDIO),
    handleVideoGenerations: handler(MODALITY_VIDEO),
  };
}

function createMediaHandler({ modality, registry, usageLogger, timeoutMs, allowedModels = null }) {
  return async function handler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const model = body.model;
    if (!model || typeof model !== 'string') {
      return sendMediaError(res, 400, 'missing model');
    }
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    if (allowed && !allowed.has(model)) {
      return sendMediaError(res, 403, `model "${model}" is not enabled for remote access`);
    }
    const host = registry.selectHostForModel(model, modality);
    if (!host) {
      return sendMediaError(res, 404, `no host is serving ${modality} model "${model}"`);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const hostLabel = `${host.host}:${host.port}`;
    const startedAt = Date.now();
    let bytes = 0;
    let logged = false;
    // Track this generation as active so the dashboard can show it (with a live
    // spinner) while the host produces the media. Removed in the finally block.
    const activeId = usageLogger.begin({
      username: req.user.username,
      model,
      host: hostLabel,
      format: modality,
      usage: `${modality.charAt(0).toUpperCase()}${modality.slice(1)} generation`,
      stream: false,
    });
    const logUsage = (status, error) => {
      if (logged) return;
      logged = true;
      try {
        usageLogger.log({
          username: req.user.username,
          model,
          host: hostLabel,
          format: modality,
          modality,
          stream: false,
          // Media requests are not chat prompts, so they get an explicit
          // label instead of the agent guess used for chat requests.
          usage: `${modality.charAt(0).toUpperCase()}${modality.slice(1)} generation`,
          // For media there are no tokens; record the produced byte count.
          size: bytes,
          input_tokens: 0,
          duration_ms: Date.now() - startedAt,
          status,
          ...(error ? { error } : {}),
        });
      } catch {
        /* usage logging must never crash a request */
      }
    };

    // Stop talking to the host if the caller goes away mid-download.
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      let upstream;
      try {
        upstream = await fetch(`http://${host.host}:${host.port}${HOST_BACKEND_PATH}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `${BEARER_PREFIX}${host.token}`,
            [MODALITY_HEADER]: modality,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        const error = new Error(`host unreachable at ${hostLabel}: ${err.message}`);
        error.status = 502;
        throw error;
      }

      if (!upstream.ok) {
        const text = await upstream.text().catch(() => '');
        const message = upstreamErrorMessage(upstream.status, text);
        // The host rejected our stored token: stop routing to it until its
        // next heartbeat refreshes the registration.
        if (upstream.status === 401 && host.nodeId) {
          try { registry.deactivate(host.nodeId); } catch { /* best effort */ }
        }
        logUsage(upstream.status, message);
        // A 4xx is the caller's problem (unknown model, bad parameters);
        // 5xx means the host or its backend failed.
        const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
        return sendMediaError(res, status, message, 'upstream_error');
      }

      res.status(upstream.status || 200);
      // Media responses are binary; keep exactly the bytes the host produced
      // and only copy the headers a consumer needs to interpret them.
      for (const header of ['content-type', 'content-disposition', 'cache-control']) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      if (upstream.body) {
        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded || res.destroyed) {
            controller.abort();
            break;
          }
          bytes += value.byteLength;
          res.write(Buffer.from(value));
        }
      }
      if (!res.writableEnded) res.end();
      logUsage(200);
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      const status = aborted ? 408 : (err && err.status) || 502;
      const message = aborted
        ? timedOut
          ? 'generation timed out'
          : 'client disconnected'
        : (err && err.message) || 'upstream error';
      logUsage(status, message);
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.write(JSON.stringify({ error: { message, type: 'upstream_error' } }));
          res.end();
        }
      } else {
        sendMediaError(res, status, message, 'upstream_error');
      }
    } finally {
      clearTimeout(timer);
      res.removeListener('close', onClose);
      usageLogger.end(activeId);
    }
  }
}

/** Best-effort human message out of an upstream error body. */
function upstreamErrorMessage(status, text) {
  const fallback = `host returned ${status}`;
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    const error = parsed && parsed.error;
    if (typeof error === 'string') return `${fallback}: ${error}`;
    if (error && error.message) return `${fallback}: ${error.message}`;
  } catch {
    /* not JSON */
  }
  return `${fallback}: ${text.slice(0, 300)}`;
}

function sendMediaError(res, status, message, type = 'invalid_request_error') {
  if (res.headersSent) return;
  res.status(status).json({ error: { message, type, code: null } });
}

module.exports = { createMediaProxy };
