'use strict';

/**
 * Consumer endpoints: local tools/apps point at the client's /v1/* and this
 * forwards them to the router server, streaming the response straight back.
 * No conversion happens on the client — the server does it.
 */
function createConsumer(serverClient) {
  async function proxy(req, res, path) {
    const controller = new AbortController();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders ? res.flushHeaders() : (() => {})();

    let upstream;
    try {
      upstream = await serverClient.forward(path, req.body, controller.signal);
    } catch (err) {
      if (!res.writableEnded) res.end();
      throw err;
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n');
        buf = parts.pop();
        for (const line of parts) {
          if (line.startsWith('data:')) res.write(line + '\n\n');
        }
      }
      if (buf.startsWith('data:')) res.write(buf + '\n\n');
    } catch (err) {
      // Host/server dropped mid-stream.
    }
    if (!res.writableEnded) res.end();
  }

  return {
    handleMessages: (req, res) => proxy(req, res, '/v1/messages'),
    handleChatCompletions: (req, res) => proxy(req, res, '/v1/chat/completions'),
    handleModels: async (req, res) => {
      const data = await serverClient.listModels();
      res.json(data);
    },
  };
}

module.exports = { createConsumer };
