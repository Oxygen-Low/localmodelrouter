'use strict';

/**
 * Anthropic <-> OpenAI conversion. This is the ONLY place that knows about the
 * two API shapes. Pure functions, easy to unit-test in isolation.
 */

function randomId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2)}`;
}

// ---- Anthropic -> OpenAI (request) --------------------------------------

function anthropicRequestToOpenAI(body = {}) {
  const messages = flattenAnthropicMessages(body.messages);
  const system = flattenSystem(body.system);
  if (system) messages.unshift({ role: 'system', content: system });

  const openai = {
    model: body.model,
    messages,
    stream: true, // we always stream from the host to unify the path
  };
  if (body.temperature != null) openai.temperature = body.temperature;
  if (body.max_tokens != null) openai.max_tokens = body.max_tokens;
  if (body.top_p != null) openai.top_p = body.top_p;
  if (body.top_k != null) openai.top_k = body.top_k;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    openai.stop = body.stop_sequences;
  } else if (Array.isArray(body.stop) && body.stop.length) {
    openai.stop = body.stop;
  }

  if (Array.isArray(body.tools) && body.tools.length) {
    openai.tools = body.tools.map((t) => mapTool(t));
    const choice = mapToolChoice(body.tool_choice);
    if (choice !== undefined) openai.tool_choice = choice;
  }
  return openai;
}

function flattenSystem(system) {
  if (!system) return null;
  if (Array.isArray(system)) {
    return system
      .map((p) => (typeof p === 'string' ? p : (p && p.text) || ''))
      .filter(Boolean)
      .join(' ');
  }
  return typeof system === 'string' ? system : '';
}

function flattenAnthropicMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const mapped of mapAnthropicMessage(m)) out.push(mapped);
  }
  return out;
}

function mapAnthropicMessage(m) {
  if (!m || typeof m !== 'object') return [];

  if (m.role === 'system') {
    const text = flattenSystem(m.content);
    return text ? [{ role: 'system', content: text }] : [];
  }

  if (m.role === 'assistant') {
    // thinking blocks are display-only: extractText ignores them, so prior
    // reasoning is not fed back to the model as conversation context.
    const text = extractText(m.content);
    const toolCalls = extractToolCalls(m.content);
    const msg = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    return [msg];
  }

  if (m.role === 'tool') {
    return [{
      role: 'tool',
      tool_call_id: m.tool_call_id || m.toolUseId || m.tool_use_id,
      content: extractText(m.content),
    }];
  }

  // Anthropic user turns can carry tool_result blocks; OpenAI represents each
  // result as its own role:"tool" message keyed by tool_call_id.
  const blocks = Array.isArray(m.content) ? m.content : null;
  if (blocks) {
    const results = extractToolResults(blocks);
    if (results.length) {
      const mapped = results.map((r) => ({
        role: 'tool',
        tool_call_id: r.tool_use_id,
        content: r.content,
      }));
      const text = extractText(blocks);
      if (text) mapped.push({ role: 'user', content: text });
      return mapped;
    }
  }

  return [{ role: 'user', content: mapUserContent(m.content) }];
}

function mapUserContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  let hasImage = false;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text || '' });
    } else if (block.type === 'image') {
      const url = imageBlockToDataUrl(block);
      if (url) {
        parts.push({ type: 'image_url', image_url: { url } });
        hasImage = true;
      }
    }
  }
  if (!hasImage) return parts.map((p) => p.text || '').join('');
  return parts;
}

function imageBlockToDataUrl(block) {
  const source = block.source || {};
  if (source.type === 'base64' && source.data) {
    return `data:${source.media_type || 'image/png'};base64,${source.data}`;
  }
  if (source.type === 'url' && source.url) return source.url;
  return null;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text || '')
    .join('');
}

function extractToolCalls(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'tool_use')
    .map((b) => ({
      // Preserve the original id so tool_result.tool_use_id still matches.
      id: b.id || randomId('toolu'),
      type: 'function',
      function: {
        name: b.name,
        arguments: JSON.stringify(b.input || {}),
      },
    }));
}

function extractToolResults(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'tool_result')
    .map((b) => ({
      tool_use_id: b.tool_use_id,
      content: typeof b.content === 'string' ? b.content : extractText(b.content),
    }));
}

function mapTool(t) {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || t.parameters || { type: 'object', properties: {} },
    },
  };
}

function mapToolChoice(choice) {
  if (choice == null) return undefined;
  if (typeof choice === 'string') return choice;
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return undefined;
}

// ---- OpenAI -> Anthropic (non-streaming response) -----------------------

function openAIResponseToAnthropic(openAI = {}) {
  const choice = (openAI.choices && openAI.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  // Reasoning models expose their chain of thought as `reasoning_content`
  // (some servers use `reasoning`). Anthropic represents it as a thinking
  // block, which must come before text/tool blocks. No signature is emitted:
  // this router never validates one, and request conversion drops the block.
  const reasoning = msg.reasoning_content ?? msg.reasoning;
  if (typeof reasoning === 'string' && reasoning.length) {
    content.push({ type: 'thinking', thinking: reasoning });
  }
  if (typeof msg.content === 'string' && msg.content.length) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input = {};
      try {
        input = typeof tc.function.arguments === 'string'
          ? JSON.parse(tc.function.arguments)
          : tc.function.arguments || {};
      } catch {
        input = {};
      }
      content.push({
        type: 'tool_use',
        id: tc.id || randomId('toolu'),
        name: tc.function && tc.function.name,
        input,
      });
    }
  }

  const rawId = openAI.id ? String(openAI.id) : randomId('msg');
  return {
    id: rawId.startsWith('msg_') ? rawId : `msg_${rawId}`,
    type: 'message',
    role: 'assistant',
    model: openAI.model,
    content,
    stop_reason: mapFinishReason(choice.finish_reason),
    usage: {
      input_tokens: (openAI.usage && openAI.usage.prompt_tokens) || 0,
      output_tokens: (openAI.usage && openAI.usage.completion_tokens) || 0,
    },
  };
}

function mapFinishReason(reason) {
  if (reason === 'length') return 'max_tokens';
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  if (reason === 'content_filter') return 'end_turn';
  return 'end_turn'; // 'stop' and defaults
}

// ---- OpenAI streams -> one OpenAI completion ----------------------------

/**
 * Aggregate streamed OpenAI chunks into a single non-streaming completion.
 * Used when the caller asked for `stream: false` (or omitted `stream` on the
 * OpenAI endpoint) while hosts always answer with SSE.
 */
function aggregateOpenAIChunks(chunks, fallbackModel) {
  let id = null;
  let model = fallbackModel;
  let created = Math.floor(Date.now() / 1000);
  let role = 'assistant';
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = { prompt_tokens: 0, completion_tokens: 0 };
  const toolCalls = [];

  for (const chunk of chunks || []) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (chunk.created) created = chunk.created;
    if (chunk.usage) {
      usage = {
        ...usage,
        ...chunk.usage,
      };
    }
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    if (delta.role) role = delta.role;
    if (typeof delta.content === 'string') content += delta.content;
    const deltaReasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof deltaReasoning === 'string') reasoning += deltaReasoning;

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : toolCalls.length;
        let acc = toolCalls[idx];
        if (!acc) {
          acc = toolCalls[idx] = {
            id: tc.id || '',
            type: 'function',
            function: { name: '', arguments: '' },
          };
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function) {
          if (tc.function.name) acc.function.name += tc.function.name;
          if (tc.function.arguments) acc.function.arguments += tc.function.arguments;
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  const message = { role, content: content.length ? content : null };
  if (reasoning.length) message.reasoning_content = reasoning;
  const calls = toolCalls.filter(Boolean);
  if (calls.length) {
    for (const call of calls) if (!call.id) call.id = randomId('call');
    message.tool_calls = calls;
  }

  return {
    id: id || randomId('chatcmpl'),
    object: 'chat.completion',
    created,
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason || (calls.length ? 'tool_calls' : 'stop'),
    }],
    usage,
  };
}

// ---- OpenAI -> Anthropic (streaming) ------------------------------------

// Build the opening Anthropic events for a streaming response. Content blocks
// (thinking, text, tool_use) are opened lazily by openAIChunkToAnthropicEvents
// in the order their first delta arrives, so a response never advertises an
// empty block it did not produce.
function anthropicStreamOpeners(openAIRequest = {}) {
  const msgId = `msg_${openAIRequest.id || Math.random().toString(36).slice(2)}`;
  return [
    {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: openAIRequest.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
  ];
}

// Per-response streaming state: which Anthropic content blocks are open, keyed
// by their source ("thinking", "text", "tool:<index>"), and the index each was
// assigned. Indices must increase across the whole message, so blocks are
// numbered in the order they first appear.
function ensureStreamState(state) {
  if (!state.openBlocks) state.openBlocks = new Map();
  if (!state.openedIndexes) state.openedIndexes = [];
  if (state.nextIndex == null) state.nextIndex = 0;
}

function openStreamBlock(state, key, contentBlock, events) {
  const index = state.nextIndex++;
  state.openBlocks.set(key, index);
  state.openedIndexes.push(index);
  events.push({ type: 'content_block_start', index, content_block: contentBlock });
  return index;
}

function closeStreamBlocks(state) {
  const events = [];
  for (const index of [...state.openedIndexes].sort((a, b) => a - b)) {
    events.push({ type: 'content_block_stop', index });
  }
  state.openedIndexes = [];
  state.openBlocks.clear();
  return events;
}

// Terminate an Anthropic stream: stop every open block, then the message
// delta and the message_stop sentinel. Used both when the host reports a
// finish_reason and when it just closes the stream.
function closeAnthropicStream(state, opts = {}) {
  ensureStreamState(state);
  const events = closeStreamBlocks(state);
  events.push({
    type: 'message_delta',
    delta: { stop_reason: opts.stopReason || 'end_turn', stop_sequence: null },
    usage: { output_tokens: opts.outputTokens || 0 },
  });
  events.push({ type: 'message_stop' });
  return events;
}

// Convert a single OpenAI completion chunk to Anthropic SSE events.
// `state` persists across chunks for this one response; see ensureStreamState.
//
// Reasoning models stream their chain of thought as `reasoning_content`
// (some servers call it `reasoning`) before the answer; it becomes an
// Anthropic thinking block. OpenAI streams tool arguments as JSON string
// fragments; Anthropic expects them as `input_json_delta.partial_json`, with
// id/name in content_block_start.
function openAIChunkToAnthropicEvents(chunk, state = {}) {
  ensureStreamState(state);
  const choices = chunk && chunk.choices;
  const choice = Array.isArray(choices) ? choices[0] : null;
  if (!choice || state.finished) return [];
  const delta = choice.delta || {};
  const events = [];

  const reasoning = delta.reasoning_content ?? delta.reasoning;
  if (typeof reasoning === 'string' && reasoning.length > 0) {
    if (!state.openBlocks.has('thinking')) {
      openStreamBlock(state, 'thinking', { type: 'thinking', thinking: '' }, events);
    }
    events.push({
      type: 'content_block_delta',
      index: state.openBlocks.get('thinking'),
      delta: { type: 'thinking_delta', thinking: reasoning },
    });
  }

  if (typeof delta.content === 'string' && delta.content.length > 0) {
    if (!state.openBlocks.has('text')) {
      openStreamBlock(state, 'text', { type: 'text', text: '' }, events);
    }
    events.push({
      type: 'content_block_delta',
      index: state.openBlocks.get('text'),
      delta: { type: 'text_delta', text: delta.content },
    });
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const toolIndex = Number.isInteger(tc.index) ? tc.index : 0;
      const key = `tool:${toolIndex}`;
      if (!state.openBlocks.has(key)) {
        openStreamBlock(state, key, {
          type: 'tool_use',
          id: tc.id || randomId('toolu'),
          name: (tc.function && tc.function.name) || '',
          input: {},
        }, events);
      }
      if (tc.function && typeof tc.function.arguments === 'string' && tc.function.arguments.length) {
        events.push({
          type: 'content_block_delta',
          index: state.openBlocks.get(key),
          delta: {
            type: 'input_json_delta',
            partial_json: tc.function.arguments,
          },
        });
      }
    }
  }

  if (choice.finish_reason) {
    state.finished = true;
    events.push(...closeAnthropicStream(state, {
      stopReason: mapFinishReason(choice.finish_reason),
      outputTokens: (chunk.usage && chunk.usage.completion_tokens) || 0,
    }));
  }

  return events;
}

// ---- Errors --------------------------------------------------------------

function openAIErrorToAnthropic(err) {
  const status = (err && err.status) || 500;
  const message = (err && err.message) || 'upstream error';
  return {
    statusCode: status,
    body: {
      type: 'error',
      error: { type: 'overloaded_error', message },
    },
  };
}

function anthropicErrorToOpenAI(err) {
  const status = (err && err.statusCode) || 500;
  const message = (err && err.message) || 'error';
  const body = err && err.body && err.body.error ? err.body.error : { type: 'overloaded_error', message };
  return {
    statusCode: status,
    body: { error: { message, type: body.type || 'overloaded_error', ...(body.code ? { code: body.code } : {}) } },
  };
}

module.exports = {
  anthropicRequestToOpenAI,
  openAIResponseToAnthropic,
  aggregateOpenAIChunks,
  openAIChunkToAnthropicEvents,
  closeAnthropicStream,
  anthropicStreamOpeners,
  openAIErrorToAnthropic,
  anthropicErrorToOpenAI,
};
