'use strict';

/**
 * Consumer endpoints: local tools/apps point at the client's /v1/* and this
 * forwards them to the router server, streaming the response straight back.
 * No conversion happens on the client — the server does it.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // fetch already decoded the body; forwarding these would corrupt it
  'content-encoding',
  'content-length',
]);

function createConsumer(serverClient) {
  async function proxy(req, res, path) {
    const controller = new AbortController();
    // Abort the upstream request when the local caller disconnects.
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    let upstream;
    try {
      upstream = await serverClient.forward(path, req.body, controller.signal);
    } catch (err) {
      if (!res.headersSent) {
        const status = Number.isInteger(err.status) && err.status >= 400 ? err.status : 502;
        const body = err.body && typeof err.body === 'object'
          ? err.body
          : { error: { message: err.message || 'upstream error', type: 'upstream_error' } };
        res.status(status).json(body);
      } else if (!res.writableEnded) {
        res.end();
      }
      res.removeListener('close', onClose);
      return;
    }

    res.status(upstream.status || 200);
    for (const [name, value] of upstream.headers) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue;
      res.setHeader(name, value);
    }
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    if (!upstream.body) {
      if (!res.writableEnded) res.end();
      res.removeListener('close', onClose);
      return;
    }

    const reader = upstream.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(Buffer.from(value));
      }
    } catch {
      // Upstream dropped mid-stream (or the caller disconnected); just close.
    }
    if (!res.writableEnded) res.end();
    res.removeListener('close', onClose);
  }

  return {
    handleMessages: (req, res) => proxy(req, res, '/v1/messages'),
    handleChatCompletions: (req, res) => proxy(req, res, '/v1/chat/completions'),
    handleImages: (req, res) => proxy(req, res, '/v1/images/generations'),
    handleAudioSpeech: (req, res) => proxy(req, res, '/v1/audio/speech'),
    handleVideos: (req, res) => proxy(req, res, '/v1/videos/generations'),
    handleModels: async (req, res) => {
      try {
        const data = await serverClient.listModels();
        res.json(data);
      } catch (err) {
        const status = Number.isInteger(err.status) && err.status >= 400 ? err.status : 502;
        res.status(status).json({ error: { message: err.message || 'models unavailable', type: 'upstream_error' } });
      }
    },
  };
}

module.exports = { createConsumer };
