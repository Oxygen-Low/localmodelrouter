'use strict';

// Extra end-to-end checks against running server (:8093), client (:8090),
// and fake-ollama (:11434). Run with: node test/e2e-extra.js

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

async function main() {
  // Signup key enforcement.
  let res = await fetch(`${SERVER}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `nokey_${Date.now()}` }),
  });
  assert('signup without key is rejected', res.status === 401, String(res.status));

  res = await fetch(`${SERVER}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `badkey_${Date.now()}`, signupKey: 'definitely-wrong' }),
  });
  assert('signup with wrong key is rejected', res.status === 401, String(res.status));

  res = await fetch(`${SERVER}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'not a valid user!', signupKey: readSignupKey() }),
  });
  assert('signup with invalid username is rejected', res.status === 400, String(res.status));

  // Sign up and configure the client.
  const signup = await fetch(`${SERVER}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `extra_${Date.now()}`, signupKey: readSignupKey() }),
  }).then((r) => r.json());
  const { username, token } = signup;
  assert('signup with valid key returns a token', typeof token === 'string' && token.startsWith('lmr_'), JSON.stringify(signup));

  res = await fetch(`${CLIENT}/api/config/server`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverIp: 'localhost', serverPort: new URL(SERVER).port, username, apiKey: token }),
  });
  assert('client configured', res.ok, await res.text());

  await fetch(`${CLIENT}/api/host/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fake-ollama:latest', backend: 'ollama', backendUrl: OLLAMA, on: true }),
  });
  await new Promise((r) => setTimeout(r, 1600));

  // 1. OpenAI non-streaming.
  res = await fetch(`${SERVER}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'hello world' }] }),
  });
  const body = await res.json();
  assert('openai non-stream is JSON', res.headers.get('content-type').includes('application/json'));
  assert('openai non-stream content', body.choices && body.choices[0].message.content.trim() === 'hello world', JSON.stringify(body));
  assert(
    'openai non-stream reasoning',
    body.choices && typeof body.choices[0].message.reasoning_content === 'string' && body.choices[0].message.reasoning_content.includes('think'),
    JSON.stringify(body.choices && body.choices[0].message)
  );
  assert('openai non-stream usage', body.usage && body.usage.completion_tokens === 2, JSON.stringify(body.usage));

  // 2. Anthropic non-streaming.
  res = await fetch(`${SERVER}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fake-ollama:latest', stream: false, messages: [{ role: 'user', content: 'alpha beta' }] }),
  });
  const msg = await res.json();
  const msgText = (msg.content || []).find((b) => b.type === 'text');
  const msgThinking = (msg.content || []).find((b) => b.type === 'thinking');
  assert('anthropic non-stream shape', msg.type === 'message' && Array.isArray(msg.content), JSON.stringify(msg));
  assert('anthropic non-stream text', msgText && msgText.text.trim() === 'alpha beta', JSON.stringify(msg.content));
  assert('anthropic non-stream reasoning', msgThinking && msgThinking.thinking.includes('think'), JSON.stringify(msg.content));
  assert('anthropic stop_reason', msg.stop_reason === 'end_turn', msg.stop_reason);

  // 3. Anthropic streaming framing: every data event must be accompanied by
  //    its `event:` line, and the stream must be properly terminated.
  res = await fetch(`${SERVER}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'a b c' }] }),
  });
  const text = await res.text();
  const eventNames = [];
  let pendingEvent = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) pendingEvent = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      eventNames.push({ event: pendingEvent, data: line.slice(5).trim() });
      pendingEvent = null;
    }
  }
  assert('anthropic events all carry event names', eventNames.every((e) => e.event), JSON.stringify(eventNames.slice(0, 3)));
  assert('anthropic starts with message_start', eventNames[0] && eventNames[0].event === 'message_start');
  assert('anthropic ends with message_stop', eventNames[eventNames.length - 1] && eventNames[eventNames.length - 1].event === 'message_stop');
  assert('anthropic text deltas present', text.includes('text_delta'));
  assert('anthropic reasoning deltas present', text.includes('thinking_delta'));
  assert('anthropic has no [DONE] sentinel', !eventNames.some((e) => e.data === '[DONE]'));

  // 4. Token reset: new token works, old token is rejected.
  const loginRes = await fetch(`${SERVER}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, token }),
  });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const reset = await fetch(`${SERVER}/api/token/reset`, {
    method: 'POST',
    headers: { Cookie: cookie },
  }).then((r) => r.json());
  const oldTokenRes = await fetch(`${SERVER}/v1/models`, { headers: { Authorization: `Bearer ${token}` } });
  const newTokenRes = await fetch(`${SERVER}/v1/models`, { headers: { Authorization: `Bearer ${reset.token}` } });
  assert('old token rejected after reset', oldTokenRes.status === 401, String(oldTokenRes.status));
  assert('new token accepted after reset', newTokenRes.status === 200, String(newTokenRes.status));

  // 5. Static path traversal is blocked.
  const traversal = await fetch(`${SERVER}/static/..%2f..%2fpackage.json`);
  assert('server static traversal blocked', traversal.status === 404, String(traversal.status));
  const clientTraversal = await fetch(`${CLIENT}/static/..%2f..%2fpackage.json`);
  assert('client static traversal blocked', clientTraversal.status === 404, String(clientTraversal.status));

  // 6. Hosts listing must not leak API tokens.
  const hostsRes = await fetch(`${SERVER}/api/hosts`, { headers: { Cookie: cookie } });
  const hosts = await hostsRes.json();
  assert('hosts listing does not leak tokens', hosts.hosts.every((h) => h.token === undefined), JSON.stringify(hosts.hosts[0]));

  // 7. Invalid host registration is rejected.
  const badHost = await fetch(`${SERVER}/api/hosts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reset.token}` },
    body: JSON.stringify({ host: 'x', port: 'not-a-port', models: [] }),
  });
  assert('invalid port rejected', badHost.status === 400, String(badHost.status));

  // 8. Dashboard chat/test proxy: the session cookie is enough, no bearer token.
  res = await fetch(`${SERVER}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'chat tab test' }] }),
  });
  const chatBody = await res.json();
  assert(
    'dashboard chat proxy works with the session cookie',
    res.ok && chatBody.choices && chatBody.choices[0].message.content.trim() === 'chat tab test',
    JSON.stringify(chatBody)
  );

  res = await fetch(`${SERVER}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fake-ollama:latest', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert('dashboard chat requires auth', res.status === 401, String(res.status));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('e2e extra crashed:', err);
  process.exit(1);
});
