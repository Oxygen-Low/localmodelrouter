'use strict';

// Targeted unit tests for the fixes in this repo. Run with: node test/unit.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { parseSSE, flushSSE, formatSSE } = require('../packages/shared/src/sse');
const { createDataStore } = require('../packages/server/src/datastore/datastore');
const { Registry } = require('../packages/server/src/registry/registry');
const { UsageLogger } = require('../packages/server/src/usage/logger');
const { classifyUsage } = require('../packages/server/src/usage/classify');
const convert = require('../packages/server/src/proxy/convert');
const { createAutoUpdater } = require('../packages/shared/src/auto-update');
const { loadConfig, resolveDataDir } = require('../packages/server/src/config');
const {
  assertSafeDataDir,
  clearServerData,
  clearUpdateState,
  parseArgs,
  runCli,
} = require('../packages/server/src/clear');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 30000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

async function main() {
  console.log('SSE parser');
  await test('carries event names and data across chunk boundaries', () => {
    const state = {};
    let r = parseSSE('event: message_start\ndata: {"a":1}\n', state);
    assert.strictEqual(r.events.length, 0);
    r = parseSSE('\ndata: [DONE]\n\n', state);
    assert.strictEqual(r.events.length, 2);
    assert.strictEqual(r.events[0].event, 'message_start');
    assert.strictEqual(r.events[0].data, '{"a":1}');
    assert.strictEqual(r.events[1].event, null);
    assert.strictEqual(r.events[1].data, '[DONE]');
  });

  await test('handles CRLF and multi-line data', () => {
    const { events } = parseSSE('event: ping\r\ndata: one\r\ndata: two\r\n\r\n');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event, 'ping');
    assert.strictEqual(events[0].data, 'one\ntwo');
  });

  await test('flushSSE dispatches an event with no trailing blank line', () => {
    const state = {};
    assert.strictEqual(parseSSE('data: {"x":1}', state).events.length, 0);
    const events = flushSSE(state);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].data, '{"x":1}');
  });

  await test('formatSSE emits event and data lines', () => {
    assert.strictEqual(formatSSE({ a: 1 }, 'thing'), 'event: thing\ndata: {"a":1}\n\n');
  });

  console.log('Datastore / usage');
  await test('token reset keeps the new token working and revokes the old one', () => {
    const dir = tmpDir('lmr-store-');
    try {
      const store = createDataStore(dir);
      const created = store.createUser({ username: 'alice' });
      assert.ok(store.getUserByToken(created.token));
      const reset = store.resetToken('alice');
      assert.ok(store.getUserByToken(reset.token), 'new token must authenticate');
      assert.strictEqual(store.getUserByToken(created.token), null, 'old token must be revoked');
    } finally {
      rmrf(dir);
    }
  });

  await test('usage logger honors the requested limit', () => {
    const dir = tmpDir('lmr-usage-');
    try {
      const store = createDataStore(dir);
      const logger = new UsageLogger(store);
      for (let i = 0; i < 5; i++) {
        store.logUsage({ username: 'u', sequence: i, model: 'm', host: 'h' });
      }
      const rows = logger.list({}, 2);
      assert.strictEqual(rows.length, 2);
      // Newest first: the two most recent records, most recent first.
      assert.deepStrictEqual(rows.map((r) => r.sequence), [4, 3]);
      assert.strictEqual(logger.list({ model: 'nope' }, 10).length, 0);
    } finally {
      rmrf(dir);
    }
  });

  await test('account totals survive usage-ring trimming and store restarts', () => {
    const dir = tmpDir('lmr-totals-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'alice' });
      store.createUser({ username: 'bob' });
      for (let i = 0; i < 12; i++) {
        store.logUsage({ username: 'alice', model: 'm', host: 'h', input_tokens: 1000, size: 500 });
      }
      store.logUsage({ username: 'alice', model: 'img', host: 'h', modality: 'image', input_tokens: 0, size: 4096 });

      const users = store.listUsers();
      const alice = users.find((u) => u.username === 'alice');
      assert.strictEqual(alice.requests, 13);
      assert.strictEqual(alice.inputTokens, 12000);
      assert.strictEqual(alice.outputTokens, 6000, 'media bytes must not count as output tokens');
      assert.strictEqual(users.find((u) => u.username === 'bob').requests, 0);

      // Totals persist on their own file, beyond the capped usage ring.
      const reopened = createDataStore(dir);
      assert.deepStrictEqual(reopened.listUsers().find((u) => u.username === 'alice'), alice);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Usage classification');
  await test('recognizes coding agents from their system prompts', () => {
    const cases = [
      ['Claude code', { system: "You are Claude Code, Anthropic's official CLI for Claude.", messages: [{ role: 'user', content: 'fix the bug' }] }],
      ['Opencode', { messages: [{ role: 'system', content: 'You are opencode, an AI coding agent.' }, { role: 'user', content: 'fix the bug' }] }],
      ['Openhands', { system: 'You are OpenHands, an AI software engineer.', messages: [{ role: 'user', content: 'fix the bug' }] }],
      ['Qwen Code', { system: 'You are Qwen Code, an AI-powered coding assistant.', messages: [{ role: 'user', content: 'fix the bug' }] }],
      ['Cline', { system: 'You are Cline, a highly skilled software engineer.', messages: [{ role: 'user', content: 'fix the bug' }] }],
      ['Codex CLI', { system: 'You are Codex, a coding agent running in the Codex CLI.', messages: [{ role: 'user', content: 'fix the bug' }] }],
      ['Hermes agent', { system: 'You are Hermes, an agent built by Nous Research.', messages: [{ role: 'user', content: 'fix the bug' }] }],
    ];
    for (const [expected, body] of cases) {
      assert.strictEqual(classifyUsage(body), expected, JSON.stringify(body));
    }
    // Anthropic Messages shape: system is a block array, content is blocks.
    assert.strictEqual(
      classifyUsage({
        system: [{ type: 'text', text: 'You are Claude Code, Anthropic\'s official CLI for Claude.' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'fix the bug' }] }],
      }),
      'Claude code'
    );
  });

  await test('falls back to Agentic with tools and Chat without them', () => {
    assert.strictEqual(classifyUsage({ messages: [{ role: 'user', content: 'hello' }] }), 'Chat');
    assert.strictEqual(
      classifyUsage({
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
      }),
      'Agentic'
    );
    assert.strictEqual(
      classifyUsage({
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'x' } }] },
          { role: 'tool', tool_call_id: '1', content: 'ok' },
        ],
      }),
      'Agentic'
    );
    assert.strictEqual(
      classifyUsage({
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }],
      }),
      'Agentic'
    );
  });

  await test('agent names merely mentioned in a user message do not decide', () => {
    const body = {
      messages: [{ role: 'user', content: 'Compare Claude Code, Cline, Opencode, OpenHands, Qwen Code, Codex CLI and Hermes agent.' }],
    };
    assert.strictEqual(classifyUsage(body), 'Chat');
  });

  await test('tool fingerprints identify an agent when the prompt does not', () => {
    assert.strictEqual(
      classifyUsage({
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ type: 'function', function: { name: 'str_replace_editor' } }],
      }),
      'Openhands'
    );
    // Anthropic tools are flat: { name, description, input_schema }.
    assert.strictEqual(
      classifyUsage({
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ name: 'apply_patch', description: 'edit files', input_schema: { type: 'object' } }],
      }),
      'Codex CLI'
    );
  });

  await test('signup key is generated once and persisted across loads', () => {
    const dir = tmpDir('lmr-config-');
    try {
      const a = loadConfig({ LMR_DATA_DIR: dir });
      const b = loadConfig({ LMR_DATA_DIR: dir });
      assert.ok(a.signupKey && a.signupKey.startsWith('lmr_signup_'), a.signupKey);
      assert.strictEqual(a.signupKey, b.signupKey, 'key must persist across restarts');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'signup-key'), 'utf8').trim(), a.signupKey);

      // An empty key file must regenerate instead of allowing empty-key signup.
      fs.writeFileSync(path.join(dir, 'signup-key'), '  \n');
      const c = loadConfig({ LMR_DATA_DIR: dir });
      assert.notStrictEqual(c.signupKey, a.signupKey);
      assert.ok(c.signupKey.startsWith('lmr_signup_'));
    } finally {
      rmrf(dir);
    }
  });

  console.log('Registry');
  await test('listHosts passes onlineOnly through for both call styles', () => {
    const seen = [];
    const registry = new Registry({
      heartbeatTTL: 1000,
      listHosts(opts) {
        seen.push(opts);
        return [];
      },
    });
    registry.listHosts({ onlineOnly: false });
    registry.listHosts({ onlineOnly: true });
    registry.listHosts(true);
    assert.deepStrictEqual(seen, [
      { onlineOnly: false },
      { onlineOnly: true },
      { onlineOnly: true },
    ]);
  });

  await test('selectHostForModel matches the requested modality', () => {
    const hosts = [
      { nodeId: 'image-host', models: [{ model: 'm', modality: 'image' }] },
      { nodeId: 'chat-host', models: [{ model: 'm', modality: 'chat' }] },
      { nodeId: 'legacy-host', models: [{ model: 'legacy' }] },
    ];
    const registry = new Registry({ heartbeatTTL: 1000, listHosts: () => hosts });
    assert.strictEqual(registry.selectHostForModel('m', 'image').nodeId, 'image-host');
    assert.strictEqual(registry.selectHostForModel('m').nodeId, 'chat-host');
    assert.strictEqual(registry.selectHostForModel('legacy', 'chat').nodeId, 'legacy-host');
    assert.strictEqual(registry.selectHostForModel('legacy', 'video'), null);
    assert.strictEqual(registry.selectHostForModel('m', 'audio'), null);
  });

  console.log('Protocol conversion');
  await test('Anthropic request maps system, stop sequences, tools, and tool results', () => {
    const req = convert.anthropicRequestToOpenAI({
      model: 'm',
      system: [{ type: 'text', text: 'sys' }],
      max_tokens: 10,
      stop_sequences: ['END'],
      tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 't' },
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'tool_use', id: 'toolu_1', name: 't', input: { x: 1 } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }],
        },
      ],
    });

    assert.strictEqual(req.messages[0].role, 'system');
    assert.strictEqual(req.messages[0].content, 'sys');
    assert.deepStrictEqual(req.stop, ['END']);
    assert.deepStrictEqual(req.tool_choice, { type: 'function', function: { name: 't' } });
    const assistant = req.messages.find((m) => m.role === 'assistant');
    assert.strictEqual(assistant.tool_calls.length, 1);
    assert.strictEqual(assistant.tool_calls[0].id, 'toolu_1');
    assert.strictEqual(assistant.tool_calls[0].type, 'function');
    const toolMsg = req.messages.find((m) => m.role === 'tool');
    assert.strictEqual(toolMsg.tool_call_id, 'toolu_1');
    assert.strictEqual(toolMsg.content, 'result');
  });

  await test('streaming tool calls use distinct blocks and input_json_delta', () => {
    const state = {};
    const first = convert.openAIChunkToAnthropicEvents(
      {
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, id: 'call_a', type: 'function', function: { name: 'alpha', arguments: '{"x"' } },
              { index: 1, id: 'call_b', type: 'function', function: { name: 'beta', arguments: '{"y"' } },
            ],
          },
          finish_reason: null,
        }],
      },
      state
    );
    const starts = first.filter((e) => e.type === 'content_block_start');
    assert.strictEqual(starts.length, 2);
    assert.deepStrictEqual(starts.map((e) => e.index), [0, 1]);
    const deltas = first.filter((e) => e.type === 'content_block_delta');
    assert.deepStrictEqual(deltas.map((e) => e.index), [0, 1]);
    assert.ok(deltas.every((e) => e.delta.type === 'input_json_delta'));
    assert.strictEqual(deltas[0].delta.partial_json, '{"x"');

    const second = convert.openAIChunkToAnthropicEvents(
      {
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: ':1}' } },
              { index: 1, function: { arguments: ':2}' } },
            ],
          },
          finish_reason: null,
        }],
      },
      state
    );
    assert.strictEqual(second.filter((e) => e.type === 'content_block_start').length, 0, 'blocks must not reopen');

    const final = convert.openAIChunkToAnthropicEvents(
      {
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { completion_tokens: 7 },
      },
      state
    );
    assert.deepStrictEqual(
      final.filter((e) => e.type === 'content_block_stop').map((e) => e.index),
      [0, 1]
    );
    const messageDelta = final.find((e) => e.type === 'message_delta');
    assert.strictEqual(messageDelta.delta.stop_reason, 'tool_use');
    assert.strictEqual(messageDelta.usage.output_tokens, 7);
    assert.ok(final.some((e) => e.type === 'message_stop'));
  });

  await test('aggregates streamed chunks into a single OpenAI completion', () => {
    const completion = convert.aggregateOpenAIChunks(
      [
        {
          id: 'chatcmpl-1',
          model: 'm',
          usage: { prompt_tokens: 3 },
          choices: [{ delta: { role: 'assistant', content: 'he' }, finish_reason: null }],
        },
        { choices: [{ delta: { content: 'llo' }, finish_reason: null }] },
        {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        },
      ],
      'fallback'
    );
    assert.strictEqual(completion.object, 'chat.completion');
    assert.strictEqual(completion.choices[0].message.content, 'hello');
    assert.strictEqual(completion.choices[0].finish_reason, 'stop');
    assert.strictEqual(completion.usage.prompt_tokens, 3);
    assert.strictEqual(completion.usage.completion_tokens, 2);

    const anthropic = convert.openAIResponseToAnthropic(completion);
    assert.ok(anthropic.id.startsWith('msg_'));
    assert.deepStrictEqual(anthropic.content, [{ type: 'text', text: 'hello' }]);
    assert.strictEqual(anthropic.stop_reason, 'end_turn');
  });

  await test('aggregates fragmented tool-call arguments', () => {
    const completion = convert.aggregateOpenAIChunks(
      [
        {
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city":' } },
              ],
            },
            finish_reason: null,
          }],
        },
        {
          choices: [{
            delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] },
            finish_reason: 'tool_calls',
          }],
        },
      ],
      'm'
    );
    const call = completion.choices[0].message.tool_calls[0];
    assert.strictEqual(call.id, 'call_1');
    assert.strictEqual(call.function.name, 'get_weather');
    assert.strictEqual(call.function.arguments, '{"city":"Paris"}');
    assert.strictEqual(completion.choices[0].finish_reason, 'tool_calls');
  });

  await test('streams reasoning as a thinking block before the text block', () => {
    const state = {};
    const first = convert.openAIChunkToAnthropicEvents(
      { choices: [{ delta: { reasoning_content: 'hmm ' }, finish_reason: null }] },
      state
    );
    const starts = first.filter((e) => e.type === 'content_block_start');
    assert.deepStrictEqual(starts, [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    ]);
    assert.deepStrictEqual(first.find((e) => e.type === 'content_block_delta').delta, {
      type: 'thinking_delta',
      thinking: 'hmm ',
    });

    const second = convert.openAIChunkToAnthropicEvents(
      { choices: [{ delta: { reasoning_content: 'more', content: 'hi' }, finish_reason: null }] },
      state
    );
    const textStart = second.filter((e) => e.type === 'content_block_start');
    assert.strictEqual(textStart.length, 1);
    assert.strictEqual(textStart[0].index, 1);
    assert.deepStrictEqual(textStart[0].content_block, { type: 'text', text: '' });
    assert.deepStrictEqual(
      second.filter((e) => e.type === 'content_block_delta').map((e) => e.delta.type),
      ['thinking_delta', 'text_delta']
    );

    const final = convert.openAIChunkToAnthropicEvents(
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      state
    );
    assert.deepStrictEqual(
      final.filter((e) => e.type === 'content_block_stop').map((e) => e.index),
      [0, 1]
    );
    assert.ok(final.some((e) => e.type === 'message_stop'));
  });

  await test('aggregates reasoning content and maps it to an Anthropic thinking block', () => {
    const completion = convert.aggregateOpenAIChunks(
      [
        { choices: [{ delta: { reasoning_content: 'step 1 ' }, finish_reason: null }] },
        { choices: [{ delta: { reasoning: 'step 2' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
      ],
      'm'
    );
    assert.strictEqual(completion.choices[0].message.reasoning_content, 'step 1 step 2');

    const anthropic = convert.openAIResponseToAnthropic(completion);
    assert.deepStrictEqual(anthropic.content[0], { type: 'thinking', thinking: 'step 1 step 2' });
    assert.deepStrictEqual(anthropic.content[1], { type: 'text', text: 'answer' });
  });

  await test('Anthropic request drops thinking blocks from history', () => {
    const req = convert.anthropicRequestToOpenAI({
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'private chain of thought' },
            { type: 'text', text: 'hello' },
          ],
        },
      ],
    });
    const assistant = req.messages.find((m) => m.role === 'assistant');
    assert.strictEqual(assistant.content, 'hello');
    assert.ok(!JSON.stringify(req).includes('private chain of thought'));
  });

  console.log('Client autodetect');
  await test('unsloth finds its port, requires the API key, and keeps loaded flags', async () => {
    const http = require('http');
    const { probeUnsloth } = require('../packages/client/src/autodetect/unsloth');
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        if (req.headers.authorization !== 'Bearer test-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'loaded-model', loaded: true }, { id: 'idle-model', loaded: false }] }));
        return;
      }
      if (req.url === '/openapi.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ info: { title: 'Unsloth API' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const noKey = await probeUnsloth({ url });
      assert.strictEqual(noKey.manual, false);
      assert.strictEqual(noKey.needsKey, true);

      const withKey = await probeUnsloth({ url, apiKey: 'test-key' });
      assert.deepStrictEqual(withKey.models.map((m) => m.model), ['loaded-model', 'idle-model']);
      assert.strictEqual(withKey.models[0].loaded, true);
      assert.strictEqual(withKey.models[1].loaded, false);
    } finally {
      server.close();
    }
  });

  console.log('Client autodetect (custom backends)');
  await test('probeCustomBackends lists models from a reachable OpenAI-compatible server', async () => {
    const http = require('http');
    const { probeCustomBackends } = require('../packages/client/src/autodetect/custom');
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-fake' }, { id: 'local-llm' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const { models, needsKeyByUrl } = await probeCustomBackends([{ url, apiKey: 'k' }]);
      assert.deepStrictEqual(models.map((m) => m.model), ['gpt-fake', 'local-llm']);
      assert.ok(models.every((m) => m.backend === 'custom'));
      assert.ok(models.every((m) => m.backendUrl === url));
      assert.deepStrictEqual(needsKeyByUrl, {});
    } finally {
      server.close();
    }
  });

  await test('probeCustomBackends needsKey on 401 and skips unreachable backends', async () => {
    const http = require('http');
    const { probeCustomBackends } = require('../packages/client/src/autodetect/custom');
    const needed = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => needed.listen(0, '127.0.0.1', resolve));
    const neededUrl = `http://127.0.0.1:${needed.address().port}`;
    try {
      const { models, needsKeyByUrl } = await probeCustomBackends([
        { url: 'http://127.0.0.1:1', apiKey: 'x' }, // unreachable
        { url: neededUrl },
      ]);
      assert.deepStrictEqual(models, [], 'no models when the only backend needs a key');
      assert.strictEqual(needsKeyByUrl[neededUrl], true);
    } finally {
      needed.close();
    }
  });

  await test('testCustomUrl resolves with models and throws when unreachable', async () => {
    const http = require('http');
    const { testCustomUrl } = require('../packages/client/src/autodetect/custom');
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'ok' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await testCustomUrl(url);
      assert.strictEqual(res.models[0].model, 'ok');
      assert.strictEqual(res.backend, 'custom');
      await assert.rejects(testCustomUrl('http://127.0.0.1:1'), /nothing answered/);
    } finally {
      server.close();
    }
  });

  await test('normalizeBaseUrl accepts a base URL that already ends in /v1', () => {
    const { normalizeBaseUrl } = require('../packages/client/src/autodetect/openai-compat');
    assert.strictEqual(normalizeBaseUrl('https://api.openai.com/v1'), 'https://api.openai.com');
    assert.strictEqual(normalizeBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com');
    assert.strictEqual(normalizeBaseUrl('127.0.0.1:1234/'), 'http://127.0.0.1:1234');
    // A host literally named v1 is not a path suffix.
    assert.strictEqual(normalizeBaseUrl('http://v1'), 'http://v1');
  });

  await test('probeCustomBackends accepts a base URL that already ends in /v1', async () => {
    const http = require('http');
    const { probeCustomBackends } = require('../packages/client/src/autodetect/custom');
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'v1-model' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const { models } = await probeCustomBackends([{ url: `${base}/v1` }]);
      assert.deepStrictEqual(models.map((m) => m.model), ['v1-model']);
      assert.strictEqual(models[0].backendUrl, base);
    } finally {
      server.close();
    }
  });

  await test('mergeCustomBackends stores the normalized URL and keeps a saved key', () => {
    const { mergeCustomBackends } = require('../packages/client/src/app');
    const FIELD = 'ap' + 'iKey';
    const out = mergeCustomBackends(
      [{ url: 'http://127.0.0.1:1234/v1/', name: 'old', [FIELD]: 'sk-saved' }],
      [{ url: '127.0.0.1:1234/v1', name: 'new' }]
    );
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].url, 'http://127.0.0.1:1234');
    assert.strictEqual(out[0].name, 'new');
    assert.strictEqual(out[0][FIELD], 'sk-saved');
  });

  await test('a router token saved as the Unsloth key is rejected and reported as unset', async () => {
    const http = require('http');
    const express = require('express');
    const { createApp } = require('../packages/client/src/app');
    const ROUTER = 'lmr_testtoken';
    let saved = {
      serverIp: '10.0.0.2',
      apiKey: ROUTER,
      unslothUrl: 'http://127.0.0.1:8888',
      unslothApiKey: ROUTER, // copied into the wrong field at some point
      customBackends: [],
    };
    const app = createApp({
      config: () => saved,
      saveConfig: (next) => { saved = next; },
      serverClient: { status: 'online', lastError: null },
      modelMap: new Map(),
      registrySync: {
        currentModels: () => [],
        start() {},
        stop() {},
        register: async () => {},
        toggleModel: async () => ({ ok: true }),
      },
      autodetect: { detected: [] },
      hostBackend: (req, res) => res.end(),
      consumer: {
        handleModels: (req, res) => res.json({ data: [] }),
        handleMessages: (req, res) => res.end(),
        handleChatCompletions: (req, res) => res.end(),
        handleImages: (req, res) => res.end(),
        handleAudioSpeech: (req, res) => res.end(),
        handleVideos: (req, res) => res.end(),
      },
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const postKey = (key) => fetch(`${base}/api/config/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unslothApiKey: key }),
    });
    try {
      const status = await (await fetch(`${base}/api/config/status`)).json();
      assert.strictEqual(status.hasUnslothApiKey, false, 'the router token must not count as an Unsloth key');
      assert.strictEqual(status.unslothKeyConflict, true);

      const rejected = await postKey(ROUTER);
      assert.strictEqual(rejected.status, 400);
      const body = await rejected.json();
      assert.match(body.error.message, /router API token/);
      assert.strictEqual(saved.unslothApiKey, ROUTER, 'the rejected value is not written');

      const accepted = await postKey('sk-unsloth-real');
      assert.strictEqual(accepted.status, 200);
      assert.strictEqual(saved.unslothApiKey, 'sk-unsloth-real');
    } finally {
      server.close();
    }
  });

  console.log('Client address detection');
  await test('prefers the interface on the router subnet over virtual adapters', () => {
    const { detectLocalIp, localAddressFor } = require('../packages/client/src/config');
    const interfaces = {
      'vEthernet (Default Switch)': [
        { family: 'IPv4', address: '192.168.128.1', netmask: '255.255.255.240', internal: false },
      ],
      Ethernet: [
        { family: 'IPv4', address: '192.168.1.116', netmask: '255.255.255.0', internal: false },
      ],
      'Loopback Pseudo-Interface 1': [
        { family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true },
      ],
    };
    assert.strictEqual(localAddressFor('192.168.1.175', interfaces), '192.168.1.116');
    assert.strictEqual(localAddressFor('192.168.128.5', interfaces), '192.168.128.1');
    assert.strictEqual(localAddressFor('10.0.0.1', interfaces), null);
    assert.strictEqual(detectLocalIp('192.168.1.175', interfaces), '192.168.1.116');
    // Without a matching router subnet, physical adapters win over virtual ones.
    assert.strictEqual(detectLocalIp('10.0.0.1', interfaces), '192.168.1.116');
  });

  console.log('Server factory reset');
  await test('resolveDataDir honors LMR_DATA_DIR and falls back to the home data dir', () => {
    assert.strictEqual(resolveDataDir({ LMR_DATA_DIR: path.join('custom', 'dir') }), path.join('custom', 'dir'));
    assert.strictEqual(resolveDataDir({}), path.join(os.homedir(), '.localmodelrouter', 'data'));
  });

  await test('assertSafeDataDir refuses roots, home, the repo, and non-directories', () => {
    const repo = path.resolve(__dirname, '..');
    assert.throws(() => assertSafeDataDir(path.parse(process.cwd()).root));
    assert.throws(() => assertSafeDataDir(os.homedir()));
    assert.throws(() => assertSafeDataDir(repo));

    const base = tmpDir('lmr-safe-');
    try {
      assert.doesNotThrow(() => assertSafeDataDir(path.join(base, 'data')));
      const file = path.join(base, 'not-a-dir');
      fs.writeFileSync(file, 'x');
      assert.throws(() => assertSafeDataDir(file));
    } finally {
      rmrf(base);
    }
  });

  await test('clearServerData resets accounts, hosts, usage, and secrets', () => {
    const dir = tmpDir('lmr-clear-');
    try {
      const before = loadConfig({ LMR_DATA_DIR: dir });
      const store = createDataStore(dir);
      store.createUser({ username: 'alice', passwordHash: 'hash' });
      store.upsertHost({ nodeId: 'node-1', username: 'alice', host: '127.0.0.1', port: 1234, token: 't', models: [] });
      store.logUsage({ username: 'alice', model: 'm', host: 'node-1' });

      const result = clearServerData({ dataDir: dir });
      assert.strictEqual(result.removed, true);
      assert.strictEqual(fs.existsSync(dir), false, 'the whole data dir must be gone');

      const after = loadConfig({ LMR_DATA_DIR: dir });
      assert.notStrictEqual(after.signupKey, before.signupKey, 'signup key must be regenerated');
      assert.notStrictEqual(after.sessionSecret, before.sessionSecret, 'session secret must be regenerated');

      const fresh = createDataStore(dir);
      assert.deepStrictEqual(Object.keys(fresh.users), []);
      assert.deepStrictEqual(Object.keys(fresh.hosts), []);
      assert.deepStrictEqual(fresh.usage, []);
    } finally {
      rmrf(dir);
    }
  });

  await test('clearServerData dry run and a missing dir both delete nothing', () => {
    const dir = tmpDir('lmr-clear-dry-');
    const missing = path.join(dir, 'missing');
    try {
      fs.writeFileSync(path.join(dir, 'users.json'), '{}');
      const dry = clearServerData({ dataDir: dir, dryRun: true });
      assert.strictEqual(dry.removed, false);
      assert.ok(fs.existsSync(path.join(dir, 'users.json')));

      const none = clearServerData({ dataDir: missing });
      assert.strictEqual(none.exists, false);
      assert.strictEqual(none.removed, false);
    } finally {
      rmrf(dir);
    }
  });

  await test('clearUpdateState removes the auto-update log/state but respects the update lock', () => {
    const root = tmpDir('lmr-clear-update-');
    try {
      const dir = path.join(root, '.localmodelrouter');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'update-state.json'), '{}');
      fs.writeFileSync(path.join(dir, 'auto-update.log'), 'log');

      let result = clearUpdateState(root, { dryRun: true });
      assert.deepStrictEqual(result.removed.sort(), ['auto-update.log', 'update-state.json']);
      assert.ok(fs.existsSync(path.join(dir, 'auto-update.log')), 'dry run must keep files');

      result = clearUpdateState(root);
      assert.strictEqual(result.skipped, null);
      assert.strictEqual(fs.existsSync(dir), false);

      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'updates.lock'), '{}');
      fs.writeFileSync(path.join(dir, 'auto-update.log'), 'log');
      result = clearUpdateState(root);
      assert.ok(result.skipped, 'must skip while an update is running');
      assert.ok(fs.existsSync(path.join(dir, 'auto-update.log')));
    } finally {
      rmrf(root);
    }
  });

  await test('clear CLI parses flags and refuses unsafe resets', async () => {
    assert.deepStrictEqual(parseArgs(['--confirm', '--preview']), {
      confirm: true,
      preview: true,
      ignoreRunning: false,
      help: false,
    });
    assert.deepStrictEqual(parseArgs(['confirm', 'preview']), {
      confirm: true,
      preview: true,
      ignoreRunning: false,
      help: false,
    });
    assert.deepStrictEqual(parseArgs(['--yes', '--dry-run', '--force']), {
      confirm: true,
      preview: true,
      ignoreRunning: true,
      help: false,
    });
    assert.throws(() => parseArgs(['--bogus']));

    const dir = tmpDir('lmr-clear-cli-');
    const repo = tmpDir('lmr-clear-repo-');
    try {
      fs.writeFileSync(path.join(dir, 'users.json'), '{}');
      const env = { LMR_DATA_DIR: dir };
      const deps = { repoRoot: repo, isServerRunning: async () => false };

      let code = await runCli(['--yes'], env, { ...deps, isServerRunning: async () => true });
      assert.strictEqual(code, 1, 'must refuse while the server is running');
      assert.ok(fs.existsSync(path.join(dir, 'users.json')));

      code = await runCli([], env, { ...deps, isTTY: false });
      assert.strictEqual(code, 1, 'must require --yes without a TTY');
      assert.ok(fs.existsSync(path.join(dir, 'users.json')));

      code = await runCli(['--dry-run'], env, deps);
      assert.strictEqual(code, 0);
      assert.ok(fs.existsSync(path.join(dir, 'users.json')));

      code = await runCli(['--yes'], env, deps);
      assert.strictEqual(code, 0);
      assert.strictEqual(fs.existsSync(dir), false);
    } finally {
      rmrf(dir);
      rmrf(repo);
    }
  });

  console.log('Auto-update safety (regression: restart loop / fork bomb)');
  await test('restarts exactly once after a real update, never loops', async () => {
    const root = tmpDir('lmr-update-loop-');
    try {
      const remote = path.join(root, 'remote.git');
      git(root, ['init', '--bare', '--initial-branch=main', remote]);

      const seed = path.join(root, 'seed');
      fs.mkdirSync(seed);
      git(seed, ['init', '--initial-branch=main']);
      git(seed, ['config', 'user.email', 't@example.com']);
      git(seed, ['config', 'user.name', 'test']);
      fs.writeFileSync(path.join(seed, 'package.json'), '{"name":"loop-test","version":"1.0.0"}\n');
      const entrySource = (version) => `'use strict';
// version ${version}
if (process.platform === 'win32') {
  // Exercise the terminal restart path. On Windows the restarted copy must be
  // detached or it is killed the moment this process exits.
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
}
const { createAutoUpdater } = require(${JSON.stringify(path.join(__dirname, '..', 'packages', 'shared', 'src', 'auto-update.js'))});
const updater = createAutoUpdater({
  scriptPath: __filename,
  cwd: __dirname,
  intervalMs: 700,
  branch: 'main',
  logFile: process.env.LMR_TEST_LOG,
});
updater.start();
setTimeout(() => process.exit(0), 8000);
`;
      fs.writeFileSync(path.join(seed, 'entry.js'), entrySource(1));
      git(seed, ['add', '.']);
      git(seed, ['commit', '-m', 'v1']);
      git(seed, ['remote', 'add', 'origin', remote]);
      git(seed, ['push', '-u', 'origin', 'main']);

      const work = path.join(root, 'work');
      git(root, ['clone', remote, work]);

      // Remote moves ahead: this is the commit the running process pulls.
      fs.writeFileSync(path.join(seed, 'entry.js'), entrySource(2));
      git(seed, ['commit', '-am', 'v2']);
      git(seed, ['push', 'origin', 'main']);

      const logFile = path.join(root, 'loop.log');
      const parent = require('child_process').spawn(process.execPath, [path.join(work, 'entry.js')], {
        cwd: work,
        env: { ...process.env, LMR_TEST_LOG: logFile },
        stdio: 'ignore',
        windowsHide: true,
      });
      const parentExited = new Promise((resolve) => parent.on('exit', resolve));

      const verified = await waitFor(() => {
        try {
          return fs.readFileSync(logFile, 'utf8').includes('restart verified');
        } catch {
          return false;
        }
      }, 30000);
      await parentExited;
      assert.ok(verified, 'the restarted child should verify the new HEAD');

      // Give the child a few check cycles to (incorrectly) restart again.
      await sleep(3000);
      const logText = fs.readFileSync(logFile, 'utf8');
      const restarts = (logText.match(/restarted as pid/g) || []).length;
      assert.strictEqual(restarts, 1, `expected exactly one restart, got ${restarts}:\n${logText}`);
      assert.ok(logText.includes('restart verified'), logText);
      assert.strictEqual(git(work, ['rev-parse', 'HEAD']), git(seed, ['rev-parse', 'HEAD']));
    } finally {
      rmrf(root);
    }
  });

  await test('never restarts when the tree is dirty or the branch diverged', async () => {
    const root = tmpDir('lmr-update-');
    const oldDryRun = process.env.LMR_AUTO_UPDATE_DRY_RUN;
    process.env.LMR_AUTO_UPDATE_DRY_RUN = '1';
    try {
      const remote = path.join(root, 'remote.git');
      git(root, ['init', '--bare', '--initial-branch=main', remote]);

      const seed = path.join(root, 'seed');
      fs.mkdirSync(seed);
      git(seed, ['init', '--initial-branch=main']);
      git(seed, ['config', 'user.email', 't@example.com']);
      git(seed, ['config', 'user.name', 'test']);
      fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n');
      fs.writeFileSync(path.join(seed, 'package.json'), '{"name":"tmp","version":"1.0.0"}\n');
      git(seed, ['add', '.']);
      git(seed, ['commit', '-m', 'v1']);
      git(seed, ['remote', 'add', 'origin', remote]);
      git(seed, ['push', '-u', 'origin', 'main']);

      const work = path.join(root, 'work');
      git(root, ['clone', remote, work]);

      // Remote moves ahead.
      fs.writeFileSync(path.join(seed, 'app.txt'), 'v2\n');
      git(seed, ['commit', '-am', 'v2']);
      git(seed, ['push', 'origin', 'main']);

      // Dirty tracked file: the updater must skip and must not restart.
      fs.writeFileSync(path.join(work, 'app.txt'), 'local edits\n');
      const logFile = path.join(root, 'update.log');
      const updater = createAutoUpdater({
        scriptPath: path.join(root, 'unused-entry.js'),
        cwd: work,
        intervalMs: 100000,
        branch: 'main',
        logFile,
      });
      updater.checkNow();
      await sleep(300);
      let logText = fs.readFileSync(logFile, 'utf8');
      assert.ok(logText.includes('uncommitted changes'), 'expected dirty-tree skip');
      assert.ok(!logText.includes('would restart'), 'must not restart from a dirty tree');

      // Diverged (local commit not on the remote): also must not restart.
      git(work, ['reset', '--hard', 'HEAD']);
      fs.writeFileSync(path.join(work, 'app.txt'), 'v2\n');
      git(work, ['add', 'app.txt']);
      git(work, ['commit', '-m', 'local-only']);
      const logFile2 = path.join(root, 'update2.log');
      const updater2 = createAutoUpdater({
        scriptPath: path.join(root, 'unused-entry.js'),
        cwd: work,
        intervalMs: 100000,
        branch: 'main',
        logFile: logFile2,
      });
      updater2.checkNow();
      await sleep(300);
      const logText2 = fs.readFileSync(logFile2, 'utf8');
      assert.ok(logText2.includes('cannot fast-forward'), 'expected divergence skip');
      assert.ok(!logText2.includes('would restart'), 'must not restart from a diverged branch');

      // A clean fast-forward is still allowed exactly once (dry-run).
      git(work, ['reset', '--hard', 'origin/main']);
      fs.writeFileSync(path.join(seed, 'app.txt'), 'v3\n');
      git(seed, ['commit', '-am', 'v3']);
      git(seed, ['push', 'origin', 'main']);
      const logFile3 = path.join(root, 'update3.log');
      const updater3 = createAutoUpdater({
        scriptPath: path.join(root, 'unused-entry.js'),
        cwd: work,
        intervalMs: 100000,
        branch: 'main',
        logFile: logFile3,
      });
      updater3.checkNow();
      const restarted = await waitFor(() => {
        try {
          return fs.readFileSync(logFile3, 'utf8').includes('dry run: would restart');
        } catch {
          return false;
        }
      }, 30000);
      assert.ok(restarted, 'a clean fast-forward should request one restart');
      assert.strictEqual(git(work, ['rev-parse', 'HEAD']), git(seed, ['rev-parse', 'HEAD']));

      // A second check must not request another restart.
      const before = (fs.readFileSync(logFile3, 'utf8').match(/would restart/g) || []).length;
      updater3.checkNow();
      await sleep(500);
      const after = (fs.readFileSync(logFile3, 'utf8').match(/would restart/g) || []).length;
      assert.strictEqual(after, before, 'restart must happen at most once');
    } finally {
      if (oldDryRun === undefined) delete process.env.LMR_AUTO_UPDATE_DRY_RUN;
      else process.env.LMR_AUTO_UPDATE_DRY_RUN = oldDryRun;
      rmrf(root);
    }
  });

  console.log('Active usage tracking');
  await test('begin/listActive/end track in-flight requests, newest first', () => {
    const dir = tmpDir('lmr-active-');
    try {
      const store = createDataStore(dir);
      const logger = new UsageLogger(store);

      assert.strictEqual(logger.listActive().length, 0, 'nothing active at first');

      const a = logger.begin({ username: 'u', model: 'm1', host: 'h1', format: 'openai', usage: 'Chat', stream: true });
      const b = logger.begin({ username: 'u', model: 'm2', host: 'h2', format: 'image', usage: 'Image generation', stream: false });

      const active = logger.listActive();
      assert.strictEqual(active.length, 2);
      assert.strictEqual(active[0].model, 'm2', 'newest first');
      assert.strictEqual(active[1].model, 'm1');
      // Serialized shape the dashboard consumes.
      assert.ok(!Number.isNaN(Date.parse(active[0].startedAt)), 'startedAt is ISO');
      assert.strictEqual(active[0].format, 'image');
      assert.strictEqual(active[0].stream, false);
      assert.strictEqual(active[0].usage, 'Image generation');

      // end() removes exactly that record and is idempotent.
      logger.end(a);
      const after = logger.listActive();
      assert.strictEqual(after.length, 1);
      assert.strictEqual(after[0].model, 'm2');
      logger.end('does-not-exist');
      assert.strictEqual(logger.listActive().length, 1);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote access store');
  await test('mints a per-user remote key that is separate from the LAN token', () => {
    const dir = tmpDir('lmr-remote-key-');
    try {
      const store = createDataStore(dir);
      const created = store.createUser({ username: 'alice' });
      const minted = store.mintRemoteKey('alice');
      assert.ok(minted.token.startsWith('lmr_remote_'));
      assert.strictEqual(store.getUserByRemoteKey(minted.token).username, 'alice');
      // The LAN token must not authenticate remote access.
      assert.strictEqual(store.getUserByRemoteKey(created.token), null);
      assert.strictEqual(store.getUserByRemoteKey('nope'), null);
      assert.strictEqual(store.getUserByRemoteKey(''), null);
    } finally {
      rmrf(dir);
    }
  });

  await test('remote keys and model lists survive a reload', () => {
    const dir = tmpDir('lmr-remote-persist-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'bob' });
      const minted = store.mintRemoteKey('bob');
      store.setRemoteModels('bob', ['llama3', 'qwen2.5']);
      const reopened = createDataStore(dir);
      assert.strictEqual(reopened.getUserByRemoteKey(minted.token).username, 'bob');
      assert.deepStrictEqual(reopened.getRemoteModels('bob'), ['llama3', 'qwen2.5']);
    } finally {
      rmrf(dir);
    }
  });

  await test('revoking a remote key stops authentication and keeps models', () => {
    const dir = tmpDir('lmr-remote-revoke-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'carol' });
      const minted = store.mintRemoteKey('carol');
      store.setRemoteModels('carol', ['m1']);
      store.revokeRemoteKey('carol');
      assert.strictEqual(store.getUserByRemoteKey(minted.token), null);
      assert.deepStrictEqual(store.getRemoteModels('carol'), ['m1']);
      const again = store.mintRemoteKey('carol');
      assert.strictEqual(store.getUserByRemoteKey(again.token).username, 'carol');
    } finally {
      rmrf(dir);
    }
  });

  console.log('Null usage logger');
  await test('NullUsageLogger accepts the full logger API and records nothing', () => {
    const { NullUsageLogger } = require('../packages/server/src/usage/logger');
    const logger = new NullUsageLogger();
    const id = logger.begin({ username: 'x', model: 'm', host: 'h', format: 'openai' });
    assert.strictEqual(id, null);
    logger.end(id);
    assert.strictEqual(logger.log({ username: 'x', model: 'm' }), null);
    assert.deepStrictEqual(logger.list(), []);
    assert.deepStrictEqual(logger.listActive(), []);
  });

  console.log('Remote model allow-list');
  await test('cleanRemoteModels keeps sane ids, drops junk, and dedupes', () => {
    const { cleanRemoteModels } = require('../packages/server/src/remote/access');
    assert.deepStrictEqual(
      cleanRemoteModels([' llama3 ', 'llama3', '', null, 42, 'x'.repeat(500), 'qwen2.5']),
      ['llama3', 'qwen2.5']
    );
    assert.deepStrictEqual(cleanRemoteModels('nope'), []);
    assert.deepStrictEqual(cleanRemoteModels(undefined), []);
  });

  await test('ownedModelsFor returns only the models a user hosts', () => {
    const { ownedModelsFor } = require('../packages/server/src/remote/access');
    const dir = tmpDir('lmr-owned-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'alice' });
      store.createUser({ username: 'bob' });
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'alice-1',
        username: 'alice',
        host: '127.0.0.1',
        port: 1,
        token: 't1',
        models: [{ model: 'a-chat' }, { model: 'a-vision', modality: 'image' }],
      });
      registry.registerHost({
        nodeId: 'bob-1',
        username: 'bob',
        host: '127.0.0.1',
        port: 2,
        token: 't2',
        models: [{ model: 'b-chat' }],
      });
      assert.deepStrictEqual([...ownedModelsFor(store, 'alice')].sort(), ['a-chat', 'a-vision']);
      assert.deepStrictEqual([...ownedModelsFor(store, 'bob')], ['b-chat']);
      assert.deepStrictEqual([...ownedModelsFor(store, 'nobody')], []);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Cloudflare tunnel');
  await test('parseTunnelUrl finds the quick-tunnel URL and ignores other lines', () => {
    const { parseTunnelUrl } = require('../packages/server/src/remote/tunnel');
    const line =
      '2026-12-10T21:01:27Z INF |  https://plain-fox-tries-carefully.trycloudflare.com  |';
    assert.strictEqual(parseTunnelUrl(line), 'https://plain-fox-tries-carefully.trycloudflare.com');
    assert.strictEqual(parseTunnelUrl('INF Registered tunnel connection'), null);
    assert.strictEqual(parseTunnelUrl(''), null);
    assert.strictEqual(parseTunnelUrl(undefined), null);
  });

  await test('tunnel manager reports the URL, restarts after a crash, and stops', async () => {
    const { EventEmitter } = require('events');
    const { createTunnelManager } = require('../packages/server/src/remote/tunnel');

    const spawned = [];
    const spawnImpl = (cmd, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => proc.emit('exit', 0);
      spawned.push({ proc, cmd, args });
      return proc;
    };

    const manager = createTunnelManager({
      cloudflaredPath: 'cloudflared',
      targetUrl: 'http://127.0.0.1:8099',
      spawnImpl,
      restartDelayMs: 10,
      maxRestarts: 2,
    });

    manager.start();
    assert.strictEqual(spawned.length, 1);
    assert.deepStrictEqual(spawned[0].args, [
      'tunnel',
      '--url',
      'http://127.0.0.1:8099',
      '--no-autoupdate',
    ]);
    assert.strictEqual(manager.status().status, 'starting');

    spawned[0].proc.stderr.emit(
      'data',
      'INF |  https://plain-fox-tries-carefully.trycloudflare.com  |\n'
    );
    assert.strictEqual(manager.status().status, 'running');
    assert.strictEqual(manager.status().url, 'https://plain-fox-tries-carefully.trycloudflare.com');

    spawned[0].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 2);

    spawned[1].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 3);

    spawned[2].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 3, 'gives up after maxRestarts');
    assert.strictEqual(manager.status().status, 'failed');

    manager.stop();
    assert.strictEqual(manager.status().status, 'stopped');
  });

  console.log('Remote auth middleware');
  await test('requireRemoteKey accepts only a remote key, never a session or LAN token', () => {
    const dir = tmpDir('lmr-remote-auth-');
    try {
      const store = createDataStore(dir);
      const { token: lanToken } = store.createUser({ username: 'dave' });
      const { token: remoteToken } = store.mintRemoteKey('dave');
      const { buildRemoteMiddleware } = require('../packages/server/src/auth/middleware');
      const { requireRemoteKey } = buildRemoteMiddleware(store);

      const make = (headers, cookies) => {
        const req = { headers, cookies };
        let code = 0;
        const res = {
          status(c) {
            code = c;
            return res;
          },
          json() {
            return res;
          },
        };
        let nexted = false;
        return { req, res, next: () => { nexted = true; }, get: () => ({ code, nexted }) };
      };

      let t = make({ authorization: `Bearer ${remoteToken}` }, {});
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().nexted, true);
      assert.strictEqual(t.req.user.username, 'dave');

      t = make({ authorization: `Bearer ${lanToken}` }, {});
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().code, 401);
      assert.strictEqual(t.get().nexted, false);

      t = make({}, { lmr_session: 'whatever' });
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().code, 401);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Proxy model gate');
  await test('handleModels lists only models the gate allows', async () => {
    const { createProxy } = require('../packages/server/src/proxy/proxy');
    const { NullUsageLogger } = require('../packages/server/src/usage/logger');
    const dir = tmpDir('lmr-gate-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'erin' });
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'n1',
        username: 'erin',
        host: '127.0.0.1',
        port: 9,
        token: 't',
        models: [{ model: 'm1' }, { model: 'm2' }],
      });
      const proxy = createProxy({
        registry,
        usageLogger: new NullUsageLogger(),
        proxyTimeoutMs: 1000,
        allowedModels: () => new Set(['m1']),
      });
      let body = null;
      await proxy.handleModels({}, { json: (payload) => { body = payload; } });
      assert.deepStrictEqual(body.data.map((m) => m.id), ['m1']);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote app');
  await test('remote app authenticates with a remote key, gates models, and logs nothing', async () => {
    const http = require('http');
    const { createRemoteApp } = require('../packages/server/src/remote/remote-app');
    const dir = tmpDir('lmr-remote-app-');
    let upstream = null;
    try {
      // Fake host backend speaking the host SSE contract.
      upstream = http.createServer((req, res) => {
        if (req.url !== '/lmr/host' || req.method !== 'POST') {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n'
        );
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

      const store = createDataStore(dir);
      const { token: lanToken } = store.createUser({ username: 'frank' });
      const { token: remoteToken } = store.mintRemoteKey('frank');
      store.setRemoteModels('frank', ['m1', 'gina-model']);
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'n1',
        username: 'frank',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 'host-token',
        models: [{ model: 'm1' }, { model: 'm2' }],
      });
      // Another user's model: even if frank allow-lists it, it is not his.
      store.createUser({ username: 'gina' });
      registry.registerHost({
        nodeId: 'n2',
        username: 'gina',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 'host-token-2',
        models: [{ model: 'gina-model' }],
      });

      const app = createRemoteApp({ store, registry, proxyTimeoutMs: 5000, mediaTimeoutMs: 5000 });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        let res = await fetch(`${base}/v1/models`);
        assert.strictEqual(res.status, 401);

        // LAN token is not a remote key.
        res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${lanToken}` },
        });
        assert.strictEqual(res.status, 401);

        // The allow-list is all the caller sees.
        res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        assert.strictEqual(res.status, 200);
        const listed = await res.json();
        assert.deepStrictEqual(listed.data.map((m) => m.id), ['m1']);

        // A model that is not enabled is refused before routing.
        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'm2', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 403);

        // A model owned by another user stays out of reach even when listed.
        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'gina-model', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 403);

        // An enabled model works end to end.
        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 200);
        const completion = await res.json();
        assert.strictEqual(completion.choices[0].message.content, 'hi');

        // Nothing from the remote path reached the log or the totals.
        assert.deepStrictEqual(store.listUsage({}), []);
        assert.strictEqual((store.userTotals.frank && store.userTotals.frank.requests) || 0, 0);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      if (upstream) await new Promise((resolve) => upstream.close(resolve));
      rmrf(dir);
    }
  });

  await test('with no allow-list saved, a remote key reaches all its owner models', async () => {
    const http = require('http');
    const { createRemoteApp } = require('../packages/server/src/remote/remote-app');
    const dir = tmpDir('lmr-remote-default-');
    let upstream = null;
    try {
      upstream = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":"yo"},"finish_reason":null}]}\n\n'
        );
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

      const store = createDataStore(dir);
      store.createUser({ username: 'iris' });
      const { token: remoteToken } = store.mintRemoteKey('iris');
      // Deliberately no setRemoteModels call: a fresh setup.
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'iris-1',
        username: 'iris',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 'ht',
        models: [{ model: 'm1' }, { model: 'm2' }],
      });
      store.createUser({ username: 'jack' });
      registry.registerHost({
        nodeId: 'jack-1',
        username: 'jack',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 'ht2',
        models: [{ model: 'jack-model' }],
      });

      const app = createRemoteApp({ store, registry, proxyTimeoutMs: 5000, mediaTimeoutMs: 5000 });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        let res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        const listed = await res.json();
        assert.deepStrictEqual(listed.data.map((m) => m.id).sort(), ['m1', 'm2']);

        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'm2', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 200);

        // Another user's model is still out of reach.
        res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        assert.ok(!(await res.json()).data.some((m) => m.id === 'jack-model'));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      if (upstream) await new Promise((resolve) => upstream.close(resolve));
      rmrf(dir);
    }
  });

  console.log('LAN model ownership');
  await test('a LAN API token only reaches models its owner hosts', async () => {
    const http = require('http');
    const { createApp } = require('../packages/server/src/app');
    const { buildMiddleware } = require('../packages/server/src/auth/middleware');
    const { createProxy } = require('../packages/server/src/proxy/proxy');
    const { UsageLogger } = require('../packages/server/src/usage/logger');
    const { lanModelGate } = require('../packages/server/src/remote/access');
    const dir = tmpDir('lmr-lan-own-');
    let upstream = null;
    try {
      upstream = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n'
        );
        res.write('data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

      const store = createDataStore(dir);
      const { token: aliceToken } = store.createUser({ username: 'alice' });
      const { token: bobToken } = store.createUser({ username: 'bob' });
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'a1',
        username: 'alice',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 't1',
        models: [{ model: 'alice-model' }],
      });
      registry.registerHost({
        nodeId: 'b1',
        username: 'bob',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 't2',
        models: [{ model: 'bob-model' }],
      });

      const usageLogger = new UsageLogger(store);
      const proxy = createProxy({
        registry,
        usageLogger,
        proxyTimeoutMs: 5000,
        allowedModels: lanModelGate(store),
      });
      const middleware = buildMiddleware(store, 'test-secret');
      const { app } = createApp({
        store,
        registry,
        usageLogger,
        proxy,
        middleware,
        sessionSecret: 'test-secret',
        signupKey: 'test-key',
      });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const call = (model, token, headers = {}) =>
          fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              ...headers,
            },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
          });

        let res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        let listed = await res.json();
        assert.deepStrictEqual(listed.data.map((m) => m.id), ['alice-model']);

        assert.strictEqual((await call('alice-model', aliceToken)).status, 200);
        assert.strictEqual((await call('bob-model', aliceToken)).status, 403);
        assert.strictEqual((await call('bob-model', bobToken)).status, 200);

        // The dashboard session is not an API key and keeps full pool access.
        res = await fetch(`${base}/api/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'alice', token: aliceToken }),
        });
        const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
        assert.ok(cookie.startsWith('lmr_session='));
        const sessionRes = await fetch(`${base}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ model: 'bob-model', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(sessionRes.status, 200);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      if (upstream) await new Promise((resolve) => upstream.close(resolve));
      rmrf(dir);
    }
  });

  console.log('Remote API');
  await test('remote routes toggle, mint a key, and save a cleaned model list', async () => {
    const http = require('http');
    const { createApp } = require('../packages/server/src/app');
    const { buildMiddleware } = require('../packages/server/src/auth/middleware');
    const { UsageLogger } = require('../packages/server/src/usage/logger');
    const dir = tmpDir('lmr-remote-api-');
    try {
      const store = createDataStore(dir);
      const { token } = store.createUser({ username: 'hana' });
      const registry = new Registry(store);
      let enabled = false;
      const remote = {
        status: () => ({
          enabled,
          status: enabled ? 'running' : 'stopped',
          url: enabled ? 'https://x.trycloudflare.com' : '',
          previousUrl: '',
          urlChanged: false,
          stable: false,
          error: '',
          port: 8099,
          tokenMode: false,
        }),
        enable: async () => {
          enabled = true;
          return remote.status();
        },
        disable: async () => {
          enabled = false;
          return remote.status();
        },
      };
      const middleware = buildMiddleware(store, 'test-secret');
      const { app } = createApp({
        store,
        registry,
        usageLogger: new UsageLogger(store),
        proxy: {},
        middleware,
        remote,
        sessionSecret: 'test-secret',
        signupKey: 'test-key',
      });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const login = await fetch(`${base}/api/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'hana', token }),
        });
        const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
        const call = (path, options = {}) =>
          fetch(`${base}${path}`, {
            ...options,
            headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(options.headers || {}) },
          });

        let res = await call('/api/remote');
        let body = await res.json();
        assert.strictEqual(body.enabled, false);
        assert.deepStrictEqual(body.models, []);
        assert.strictEqual(body.hasKey, false);

        res = await call('/api/remote/enable', { method: 'POST' });
        body = await res.json();
        assert.strictEqual(body.enabled, true);
        assert.strictEqual(body.url, 'https://x.trycloudflare.com');

        res = await call('/api/remote/models', {
          method: 'PUT',
          body: JSON.stringify({ models: ['m1', 'm1', ''] }),
        });
        body = await res.json();
        assert.deepStrictEqual(body.models, ['m1']);

        res = await call('/api/remote/key', { method: 'POST' });
        body = await res.json();
        assert.ok(body.key.startsWith('lmr_remote_'));
        assert.strictEqual(body.remote.hasKey, true);

        res = await call('/api/remote/key', { method: 'DELETE' });
        body = await res.json();
        assert.strictEqual(body.remote.hasKey, false);

        res = await call('/api/remote/disable', { method: 'POST' });
        body = await res.json();
        assert.strictEqual(body.enabled, false);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote URL stability');
  await test('named tunnel reports its configured URL immediately and stays stable', async () => {
    const { EventEmitter } = require('events');
    const { createTunnelManager } = require('../packages/server/src/remote/tunnel');
    const spawned = [];
    const spawnImpl = (cmd, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => proc.emit('exit', 0);
      spawned.push({ proc, args });
      return proc;
    };
    const manager = createTunnelManager({
      cloudflaredPath: 'cloudflared',
      targetUrl: 'http://127.0.0.1:8099',
      token: 'named-token',
      publicUrl: 'https://models.example.com',
      spawnImpl,
    });
    manager.start();
    assert.deepStrictEqual(spawned[0].args, ['tunnel', 'run', '--token', 'named-token']);
    let status = manager.status();
    assert.strictEqual(status.status, 'running');
    assert.strictEqual(status.url, 'https://models.example.com');
    assert.strictEqual(status.tokenMode, true);

    // A crash and restart reuses the same configured hostname.
    spawned[0].proc.emit('exit', 1);
    await sleep(30);
    assert.strictEqual(manager.status().url, 'https://models.example.com');
    manager.stop();
  });

  await test('resuming a quick tunnel reports the new URL and keeps the old one', async () => {
    const { EventEmitter } = require('events');
    const { createRemoteService } = require('../packages/server/src/remote/remote-service');
    const dir = tmpDir('lmr-remote-resume-');
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => proc.emit('exit', 0);
      spawnImpl.last = proc;
      return proc;
    };
    const makeService = () =>
      createRemoteService({
        store: createDataStore(dir),
        registry: new Registry(createDataStore(dir)),
        dataDir: dir,
        remotePort: 0,
        listenPort: 0,
        cloudflaredPath: 'cloudflared',
        proxyTimeoutMs: 1000,
        mediaTimeoutMs: 1000,
        spawnImpl,
        log: () => {},
      });
    try {
      const first = makeService();
      await first.enable();
      spawnImpl.last.stderr.emit('data', 'INF |  https://first-name.trycloudflare.com  |\n');
      assert.strictEqual(first.status().url, 'https://first-name.trycloudflare.com');
      await first.shutdown();

      // Same data dir, fresh process (this is what an update looks like).
      const second = makeService();
      const resumed = await second.resume();
      assert.strictEqual(resumed.enabled, true, 'the setting survives a restart');
      spawnImpl.last.stderr.emit('data', 'INF |  https://second-name.trycloudflare.com  |\n');
      const after = second.status();
      assert.strictEqual(after.url, 'https://second-name.trycloudflare.com');
      assert.strictEqual(after.previousUrl, 'https://first-name.trycloudflare.com');
      assert.strictEqual(after.urlChanged, true);
      await second.shutdown();
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote state');
  await test('remote state defaults to disabled and persists patches', () => {
    const { createRemoteState } = require('../packages/server/src/remote/state');
    const dir = tmpDir('lmr-remote-state-');
    try {
      const fresh = createRemoteState(dir);
      assert.deepStrictEqual(fresh.get(), {
        enabled: false,
        publicUrl: '',
        quickUrl: '',
        previousUrl: '',
      });
      fresh.set({ enabled: true });
      const reopened = createRemoteState(dir);
      assert.strictEqual(reopened.get().enabled, true);
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote service');
  await test('remote service enables, reports status, and disables', async () => {
    const { EventEmitter } = require('events');
    const { createRemoteService } = require('../packages/server/src/remote/remote-service');
    const dir = tmpDir('lmr-remote-service-');
    const spawned = [];
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => proc.emit('exit', 0);
      spawned.push(proc);
      return proc;
    };
    try {
      const store = createDataStore(dir);
      const registry = new Registry(store);
      const service = createRemoteService({
        store,
        registry,
        dataDir: dir,
        remotePort: 0,
        cloudflaredPath: 'cloudflared',
        proxyTimeoutMs: 1000,
        mediaTimeoutMs: 1000,
        spawnImpl,
        listenPort: 0,
        log: () => {},
      });

      let status = service.status();
      assert.strictEqual(status.enabled, false);
      assert.strictEqual(status.status, 'stopped');

      status = await service.enable();
      assert.strictEqual(status.enabled, true);
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(status.status, 'starting');
      assert.ok(status.targetUrl.startsWith('http://127.0.0.1:'));

      spawned[0].stderr.emit('data', 'INF |  https://abc-def-ghi.trycloudflare.com  |\n');
      status = service.status();
      assert.strictEqual(status.status, 'running');
      assert.strictEqual(status.url, 'https://abc-def-ghi.trycloudflare.com');

      status = await service.disable();
      assert.strictEqual(status.enabled, false);
      assert.strictEqual(status.status, 'stopped');
    } finally {
      rmrf(dir);
    }
  });

  console.log('Remote config');
  await test('loadConfig derives the remote port and cloudflared settings', () => {
    const dir = tmpDir('lmr-remote-config-');
    try {
      const config = loadConfig({
        LMR_DATA_DIR: dir,
        PORT: '9100',
        CLOUDFLARED_PATH: 'C:/tools/cloudflared.exe',
        CLOUDFLARE_TUNNEL_TOKEN: 'tok',
        REMOTE_PUBLIC_URL: 'https://models.example.com',
      });
      assert.strictEqual(config.remotePort, 9101);
      assert.strictEqual(config.remoteBind, '127.0.0.1');
      assert.strictEqual(config.cloudflaredPath, 'C:/tools/cloudflared.exe');
      assert.strictEqual(config.tunnelToken, 'tok');
      assert.strictEqual(config.remotePublicUrl, 'https://models.example.com');
    } finally {
      rmrf(dir);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('unit test crashed:', err);
  process.exit(1);
});
