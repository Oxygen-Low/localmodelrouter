'use strict';

// Self-contained tests for image / audio / video generation support.
// Run with: node test/media.js
//
// Spins up its own router, a fake host backend, and a fake OpenAI-compatible
// media server, so no external processes are needed.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { createDataStore } = require('../packages/server/src/datastore/datastore');
const { Registry } = require('../packages/server/src/registry/registry');
const { UsageLogger } = require('../packages/server/src/usage/logger');
const { createProxy } = require('../packages/server/src/proxy/proxy');
const { buildMiddleware } = require('../packages/server/src/auth/middleware');
const { createApp } = require('../packages/server/src/app');
const { loadConfig } = require('../packages/server/src/config');
const { createHostBackend } = require('../packages/client/src/host-backend');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err}`);
  }
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function post(url, body, token) {
  return fetch(url, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

// ---- Router side ---------------------------------------------------------

// A host backend that answers each modality differently, like a real client
// forwarding to Ollama / Unsloth / a media server.
function createFakeHost() {
  const seen = [];
  const app = express();
  app.use(express.json());
  app.post('/lmr/host', (req, res) => {
    const modality = req.headers['x-lmr-modality'] || 'chat';
    seen.push({ modality, body: req.body, auth: req.headers.authorization });
    if (req.body.model === 'broken-model') {
      return res.status(500).json({ error: { message: 'backend exploded' } });
    }
    if (modality === 'image') {
      return res.json({ created: 1, data: [{ b64_json: 'aW1hZ2U=' }] });
    }
    if (modality === 'audio') {
      res.setHeader('Content-Type', 'audio/mpeg');
      return res.send(Buffer.from('AUDIO-BYTES'));
    }
    if (modality === 'video') {
      return res.json({ data: [{ url: 'http://example.test/clip.mp4' }] });
    }
    return res.status(400).json({ error: { message: `unexpected modality ${modality}` } });
  });
  return { app, seen };
}

async function createRouter() {
  const dir = tmpDir('lmr-media-');
  const config = loadConfig({ LMR_DATA_DIR: dir });
  const store = createDataStore(dir, { heartbeatTTL: config.heartbeatTTL });
  const registry = new Registry(store);
  const usageLogger = new UsageLogger(store);
  const proxy = createProxy({ registry, usageLogger, proxyTimeoutMs: 5000, mediaTimeoutMs: 5000 });
  const middleware = buildMiddleware(store, config.sessionSecret);
  const { app } = createApp({
    store,
    registry,
    usageLogger,
    proxy,
    middleware,
    sessionSecret: config.sessionSecret,
    signupKey: config.signupKey,
  });
  const { server, url } = await listen(app);
  return { dir, store, server, url, signupKey: config.signupKey };
}

async function signup(baseUrl, signupKey) {
  const username = `media_${Date.now()}`;
  const res = await post(`${baseUrl}/api/signup`, { username, signupKey });
  const body = await res.json();
  assert.ok(res.ok, JSON.stringify(body));
  return { username: body.username, token: body.token };
}

async function sessionCookie(baseUrl, username, token) {
  const res = await post(`${baseUrl}/api/login`, { username, token });
  assert.ok(res.ok, await res.text());
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function registerHost(baseUrl, token, hostPort) {
  const res = await post(`${baseUrl}/api/hosts`, {
    host: '127.0.0.1',
    port: hostPort,
    nodeId: 'node-media-test',
    models: [
      { model: 'img-model', backend: 'openai', backendUrl: 'http://127.0.0.1:1', modality: 'image' },
      { model: 'aud-model', backend: 'openai', backendUrl: 'http://127.0.0.1:1', modality: 'audio' },
      { model: 'vid-model', backend: 'unsloth', backendUrl: 'http://127.0.0.1:1', modality: 'video' },
      { model: 'broken-model', backend: 'openai', backendUrl: 'http://127.0.0.1:1', modality: 'image' },
      { model: 'chat-model', backend: 'ollama', backendUrl: 'http://127.0.0.1:1' },
    ],
  }, token);
  assert.ok(res.ok, await res.text());
}

async function main() {
  console.log('Router media proxy');
  const router = await createRouter();
  const fakeHost = createFakeHost();
  const fakeHostServer = await listen(fakeHost.app);
  try {
    const { username, token } = await signup(router.url, router.signupKey);
    await registerHost(router.url, token, fakeHostServer.server.address().port);

    await test('image generation is routed, forwarded, and passed through', async () => {
      const res = await post(`${router.url}/v1/images/generations`, { model: 'img-model', prompt: 'a red panda' }, token);
      assert.strictEqual(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('application/json'));
      const body = await res.json();
      assert.deepStrictEqual(body.data, [{ b64_json: 'aW1hZ2U=' }]);
      const last = fakeHost.seen[fakeHost.seen.length - 1];
      assert.strictEqual(last.modality, 'image');
      assert.strictEqual(last.body.prompt, 'a red panda');
    });

    await test('speech generation streams raw audio bytes back', async () => {
      const res = await post(`${router.url}/v1/audio/speech`, { model: 'aud-model', input: 'hello' }, token);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('content-type'), 'audio/mpeg');
      assert.strictEqual(await res.text(), 'AUDIO-BYTES');
      assert.strictEqual(fakeHost.seen[fakeHost.seen.length - 1].modality, 'audio');
    });

    await test('video generation is routed to a video host', async () => {
      const res = await post(`${router.url}/v1/videos/generations`, { model: 'vid-model', prompt: 'waves' }, token);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.data[0].url, 'http://example.test/clip.mp4');
      assert.strictEqual(fakeHost.seen[fakeHost.seen.length - 1].modality, 'video');
    });

    await test('a model is not routed to a host of a different modality', async () => {
      const res = await post(`${router.url}/v1/images/generations`, { model: 'aud-model', prompt: 'x' }, token);
      assert.strictEqual(res.status, 404);
      const body = await res.json();
      assert.ok(body.error.message.includes('no host'), JSON.stringify(body));
    });

    await test('legacy entries without a modality are still chat models', async () => {
      const res = await post(`${router.url}/v1/images/generations`, { model: 'chat-model', prompt: 'x' }, token);
      assert.strictEqual(res.status, 404);
    });

    await test('missing model, missing auth, and host failures are reported', async () => {
      let res = await post(`${router.url}/v1/images/generations`, { prompt: 'x' }, token);
      assert.strictEqual(res.status, 400);

      res = await post(`${router.url}/v1/images/generations`, { model: 'img-model', prompt: 'x' });
      assert.strictEqual(res.status, 401);

      res = await post(`${router.url}/v1/images/generations`, { model: 'broken-model', prompt: 'x' }, token);
      assert.strictEqual(res.status, 502);
      const body = await res.json();
      assert.ok(body.error.message.includes('backend exploded'), JSON.stringify(body));
    });

    await test('the dashboard session route dispatches by modality', async () => {
      const cookie = await sessionCookie(router.url, username, token);
      let res = await fetch(`${router.url}/api/generate/image`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, Cookie: cookie },
        body: JSON.stringify({ model: 'img-model', prompt: 'via dashboard' }),
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual((await res.json()).data, [{ b64_json: 'aW1hZ2U=' }]);

      res = await fetch(`${router.url}/api/generate/image`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ model: 'img-model', prompt: 'x' }),
      });
      assert.strictEqual(res.status, 401);
    });

    await test('media usage is logged with its modality', () => {
      const logs = router.store.listUsage({});
      const modalities = new Set(logs.map((l) => l.modality));
      assert.ok(modalities.has('image'), JSON.stringify([...modalities]));
      assert.ok(modalities.has('audio'));
      assert.ok(modalities.has('video'));
      const audio = logs.find((l) => l.modality === 'audio');
      assert.strictEqual(audio.format, 'audio');
      assert.strictEqual(audio.size, Buffer.byteLength('AUDIO-BYTES'));
    });
  } finally {
    await close(fakeHostServer.server);
    await close(router.server);
    rmrf(router.dir);
  }

  console.log('Host backend media forwarding');
  const upstreamSeen = [];
  const upstream = express();
  upstream.use(express.json());
  upstream.post('/v1/images/generations', (req, res) => {
    upstreamSeen.push({ path: req.path, auth: req.headers.authorization, body: req.body });
    res.json({ ok: 'image' });
  });
  upstream.post('/v1/audio/speech', (req, res) => {
    upstreamSeen.push({ path: req.path, auth: req.headers.authorization, body: req.body });
    res.setHeader('Content-Type', 'audio/wav');
    res.send(Buffer.from('RIFF-WAV'));
  });
  upstream.post('/v1/videos/generations', (req, res) => {
    upstreamSeen.push({ path: req.path, auth: req.headers.authorization, body: req.body });
    res.json({ ok: 'video' });
  });
  upstream.post('/v1/chat/completions', (req, res) => {
    upstreamSeen.push({ path: req.path, auth: req.headers.authorization, body: req.body });
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  const upstreamServer = await listen(upstream);

  const modelMap = new Map([
    ['img2', { backend: 'openai', backendUrl: upstreamServer.url }],
    ['aud2', { backend: 'openai', backendUrl: upstreamServer.url }],
    ['vid2', { backend: 'unsloth', backendUrl: upstreamServer.url }],
    ['chat-openai', { backend: 'openai', backendUrl: upstreamServer.url }],
    ['chat-custom', { backend: 'custom', backendUrl: upstreamServer.url }],
    ['img-custom', { backend: 'custom', backendUrl: upstreamServer.url }],
    ['chat-ollama', { backend: 'ollama', backendUrl: 'http://127.0.0.1:1' }],
  ]);
  const cfg = {
    apiKey: 'host-secret',
    openaiApiKey: 'sk-openai',
    unslothApiKey: 'sk-unsloth',
    // Stored the way a user may have entered it (version suffix, trailing
    // slash): the host backend must still find this key for the normalized
    // model backendUrl.
    customBackends: [{ url: `${upstreamServer.url}/v1/`, apiKey: 'sk-custom' }],
  };
  const hostApp = express();
  hostApp.use(express.json());
  hostApp.post('/lmr/host', createHostBackend(modelMap, () => cfg));
  const hostServer = await listen(hostApp);

  const hostPost = (modality, body, token = 'host-secret') =>
    fetch(`${hostServer.url}/lmr/host`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}`, 'X-LMR-Modality': modality },
      body: JSON.stringify(body),
    });

  try {
    await test('image requests hit the OpenAI images path with the right key', async () => {
      const res = await hostPost('image', { model: 'img2', prompt: 'cat' });
      assert.strictEqual(res.status, 200);
      const last = upstreamSeen[upstreamSeen.length - 1];
      assert.strictEqual(last.path, '/v1/images/generations');
      assert.strictEqual(last.auth, 'Bearer sk-openai');
      assert.strictEqual(last.body.prompt, 'cat');
    });

    await test('audio bytes are passed through untouched', async () => {
      const res = await hostPost('audio', { model: 'aud2', input: 'hi' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('content-type'), 'audio/wav');
      assert.strictEqual(await res.text(), 'RIFF-WAV');
      assert.strictEqual(upstreamSeen[upstreamSeen.length - 1].path, '/v1/audio/speech');
    });

    await test('video requests use the canonical path and the unsloth key', async () => {
      const res = await hostPost('video', { model: 'vid2', prompt: 'sea' });
      assert.strictEqual(res.status, 200);
      const last = upstreamSeen[upstreamSeen.length - 1];
      assert.strictEqual(last.path, '/v1/videos/generations');
      assert.strictEqual(last.auth, 'Bearer sk-unsloth');
    });

    await test('chat still streams through the same OpenAI-compatible path', async () => {
      const res = await fetch(`${hostServer.url}/lmr/host`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, Authorization: 'Bearer host-secret' },
        body: JSON.stringify({ model: 'chat-openai', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.strictEqual(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes('data: {"choices"') && text.includes('[DONE]'), text);
      const last = upstreamSeen[upstreamSeen.length - 1];
      assert.strictEqual(last.path, '/v1/chat/completions');
      assert.strictEqual(last.body.stream, true);
      assert.strictEqual(last.auth, 'Bearer sk-openai');
    });

    await test('custom backend chat streams with the per-backend key', async () => {
      const res = await fetch(`${hostServer.url}/lmr/host`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, Authorization: 'Bearer host-secret' },
        body: JSON.stringify({ model: 'chat-custom', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.strictEqual(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes('data: {"choices"') && text.includes('[DONE]'), text);
      const last = upstreamSeen[upstreamSeen.length - 1];
      assert.strictEqual(last.path, '/v1/chat/completions');
      assert.strictEqual(last.auth, 'Bearer sk-custom');
    });

    await test('custom backend image forwarding uses the per-backend key', async () => {
      const res = await hostPost('image', { model: 'img-custom', prompt: 'cat' });
      assert.strictEqual(res.status, 200);
      const last = upstreamSeen[upstreamSeen.length - 1];
      assert.strictEqual(last.path, '/v1/images/generations');
      assert.strictEqual(last.auth, 'Bearer sk-custom');
    });

    await test('ollama models reject media with a clear 501', async () => {
      const res = await hostPost('image', { model: 'chat-ollama', prompt: 'x' });
      assert.strictEqual(res.status, 501);
      const body = await res.json();
      assert.ok(body.error.message.includes('ollama cannot generate image'), JSON.stringify(body));
    });

    await test('bad host token and unknown models are rejected', async () => {
      let res = await hostPost('image', { model: 'img2', prompt: 'x' }, 'wrong');
      assert.strictEqual(res.status, 401);
      res = await hostPost('image', { model: 'nope', prompt: 'x' });
      assert.strictEqual(res.status, 404);
    });
  } finally {
    await close(hostServer.server);
    await close(upstreamServer.server);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('media test crashed:', err);
  process.exit(1);
});
