'use strict';

// End-to-end integration test:
//   server (:8093, override with SERVER_URL) <-> client (:8090) host backend <-> fake Ollama (:11434)
// Run with: node test/integration.js
// Requires: server, client, and fake-ollama already running.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVER = process.env.SERVER_URL || 'http://localhost:8093';
const CLIENT = process.env.CLIENT_URL || 'http://localhost:8090';
const OLLAMA = process.env.OLLAMA_URL || 'http://localhost:11434';

let passed = 0;
let failed = 0;
function assert(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${extra ? ` (${extra})` : ''}`);
  }
}

function readSignupKey() {
  if (process.env.LMR_SIGNUP_KEY) return process.env.LMR_SIGNUP_KEY;
  const dir = process.env.LMR_DATA_DIR || path.join(os.homedir(), '.localmodelrouter', 'data');
  return fs.readFileSync(path.join(dir, 'signup-key'), 'utf8').trim();
}

async function signup() {
  const res = await fetch(`${SERVER}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `itest_${Date.now()}`, signupKey: readSignupKey() }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`signup failed (${res.status}): ${JSON.stringify(body)}`);
  return { username: body.username, token: body.token };
}

async function collectAnthropic(url, body, token) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let reasoning = '';
  let inputTokens = 0;
  let outputTokens = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const line of parts) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let evt;
      try { evt = JSON.parse(data); } catch { continue; }
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') text += evt.delta.text || '';
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'thinking_delta') reasoning += evt.delta.thinking || '';
      if (evt.type === 'message_start') inputTokens = evt.message?.usage?.input_tokens || 0;
      if (evt.type === 'message_delta') outputTokens = evt.usage?.output_tokens || 0;
    }
  }
  return { text, reasoning, inputTokens, outputTokens };
}

async function loginCookie() {
  const cj = await fetch(`${SERVER}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, token }),
  });
  return (cj.headers.get('set-cookie') || '').split(';')[0];
}

// Fire a streaming request but do NOT await its completion: the server keeps
// the request "active" until the stream ends, so we can observe it mid-flight
// via /api/usage/active, then confirm it clears once the stream drains.
async function withActiveAssertion(label, doRequest) {
  const cookie = await loginCookie();
  const headers = { 'Content-Type': 'application/json', Cookie: cookie };
  const inflight = doRequest(headers);
  const seen = await waitFor(async () => {
    const res = await fetch(`${SERVER}/api/usage/active`, { headers });
    const { active } = await res.json();
    return active.some((r) => r.model === 'fake-ollama:latest');
  }, 4000, 100);
  assert(`active request shown during ${label}`, seen);
  await inflight; // let the stream finish
  await waitFor(async () => {
    const res = await fetch(`${SERVER}/api/usage/active`, { headers });
    const { active } = await res.json();
    return !active.some((r) => r.model === 'fake-ollama:latest');
  }, 4000, 100);
  assert(`active request cleared after ${label}`, true);
}

async function main() {
  const { username, token } = await signup();
  console.log('signup token:', token.slice(0, 16) + '…');

  // 1. Configure the client to point at the server.
  console.log('\n[1] configuring client -> server');
  let res = await fetch(`${CLIENT}/api/config/server`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverIp: 'localhost', serverPort: new URL(SERVER).port || null, username, apiKey: token }),
  });
  assert('client configured', res.ok, await res.text());

  // 2. Detect local models (fake Ollama).
  console.log('\n[2] detecting local models');
  res = await fetch(`${CLIENT}/api/models/detected`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const { detected } = await res.json();
  const fakeModel = detected.find((m) => m.model === 'fake-ollama:latest');
  assert('fake-ollama detected', !!fakeModel, JSON.stringify(detected));

  // 3. Toggle the model on (host it).
  console.log('\n[3] toggling model on');
  res = await fetch(`${CLIENT}/api/host/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fake-ollama:latest', backend: 'ollama', backendUrl: OLLAMA, on: true }),
  });
  assert('model toggled on', res.ok, await res.text());

  // Give the heartbeat a moment to register with the server.
  await new Promise((r) => setTimeout(r, 1600));

  // 4. Server should now list the model.
  console.log('\n[4] server lists the model');
  res = await fetch(`${SERVER}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
  const models = await res.json();
  assert('server exposes fake-ollama', models.data.some((m) => m.id === 'fake-ollama:latest'), JSON.stringify(models.data));

  // 5. Chat through the server (Anthropic format) -> client -> fake Ollama.
  console.log('\n[5] streaming chat via server (Anthropic)');
  const r1 = await collectAnthropic(`${SERVER}/v1/messages`, {
    model: 'fake-ollama:latest',
    messages: [{ role: 'user', content: 'one two three' }],
  }, token);
  assert('received streamed text', r1.text.includes('one') && r1.text.includes('three'), JSON.stringify(r1.text));
  assert('received streamed reasoning', r1.reasoning.includes('think'), JSON.stringify(r1.reasoning));
  assert('reasoning did not leak into text', !r1.text.includes('think'), JSON.stringify(r1.text));
  assert('output tokens captured', r1.outputTokens === 3, `got ${r1.outputTokens}`);

  // 6. Chat via OpenAI format.
  console.log('\n[6] streaming chat via server (OpenAI)');
  const r2res = await fetch(`${SERVER}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'a b' }], stream: true }),
  });
  const r2reader = r2res.body.getReader();
  const decoder = new TextDecoder();
  let buf2 = '';
  let out2 = '';
  let reasoning2 = '';
  while (true) {
    const { done, value } = await r2reader.read();
    if (done) break;
    buf2 += decoder.decode(value, { stream: true });
    const parts = buf2.split('\n');
    buf2 = parts.pop();
    for (const line of parts) {
      if (line.startsWith('data:')) {
        const d = line.slice(5).trim();
        if (d === '[DONE]' || !d) continue;
        const chunk = JSON.parse(d);
        out2 += chunk?.choices?.[0]?.delta?.content || '';
        reasoning2 += chunk?.choices?.[0]?.delta?.reasoning_content || '';
      }
    }
  }
  assert('openai stream received', out2.includes('a') && out2.includes('b'), JSON.stringify(out2));
  assert('openai stream carries reasoning_content', reasoning2.includes('think'), JSON.stringify(reasoning2));
  assert('openai reasoning did not leak into content', !out2.includes('think'), JSON.stringify(out2));

  // 6b. Active request is visible while the stream is in flight.
  console.log('\n[6b] active request visible mid-stream');
  await withActiveAssertion('a streaming chat', (headers) =>
    fetch(`${SERVER}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'one two three' }], stream: true }),
    }).then((r) => r.text())
  );

  // 7. Usage logged (via session cookie from login).
  console.log('\n[7] usage logged');
  const cj = await fetch(`${SERVER}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, token }),
  });
  const setCookie = cj.headers.get('set-cookie') || '';
  res = await fetch(`${SERVER}/api/usage?limit=50`, {
    headers: { Cookie: setCookie.split(';')[0] },
  });
  const usage = await res.json();
  assert('usage endpoint responds', Array.isArray(usage.logs), JSON.stringify(usage));
  assert('usage recorded >=2 requests', usage.logs.length >= 2, `got ${usage.logs.length}`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('integration test crashed:', err);
  process.exit(1);
});
