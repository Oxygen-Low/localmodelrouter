'use strict';

/**
 * Anthropic <-> OpenAI conversion. This is the ONLY place that knows about the
 * two API shapes. Pure functions, easy to unit-test in isolation.
 */

// ---- Anthropic -> OpenAI (request) --------------------------------------

function anthropicRequestToOpenAI(body) {
  const messages = (body.messages || []).map((m) => mapAnthropicMessage(m));
  const system = flattenSystem(body.system);
  if (system) messages.unshift({ role: 'system', content: system });

  const openai = {
    model: body.model,
    messages,
    stream: true, // we always stream to the host to unify the path
    temperature: body.temperature,
    max_tokens: body.max_tokens,
  };

  if (body.stop && Array.isArray(body.stop) && body.stop.length) openai.stop = body.stop;
  if (body.temperature == null) delete openai.temperature;
  if (body.max_tokens == null) delete openai.max_tokens;

  if (body.tools && body.tools.length) {
    openai.tools = body.tools.map((t) => mapTool(t));
    openai.tool_choice = body.tool_choice || 'auto';
  }
  return openai;
}

function flattenSystem(system) {
  if (!system) return null;
  if (Array.isArray(system)) return system.map((p) => (typeof p === 'string' ? p : p.content || '')).join(' ');
  return system;
}

function mapAnthropicMessage(m) {
  if (m.role === 'system') {
    // Rare, but treat as system content.
    return { role: 'system', content: flattenSystem(m.content) };
  }
  const text = extractText(m.content);
  const toolCalls = extractToolCalls(m.content);
  const toolResults = extractToolResults(m.content);

  if (m.role === 'assistant') {
    const msg = { role: 'assistant', content: text || null };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    return msg;
  }
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.tool_call_id || m.toolUseId, content: extractText(m.content) };
  }
  if (toolResults.length) {
    // User message composed of tool results.
    return { role: 'user', content: toolResults.map((r) => r.content) };
  }
  return { role: m.role === 'user' ? 'user' : 'user', content: text };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function extractToolCalls(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'tool_use')
    .map((b) => ({
      id: `toolu_${b.id || 'call'}`,
      type: 'tool',
      function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
    }));
}

function extractToolResults(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'tool_result')
    .map((b) => ({ content: extractText(b.content) }));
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

// ---- OpenAI -> Anthropic (non-streaming response) -----------------------

function openAIResponseToAnthropic(openAI) {
  const msg = openAI.choices[0].message;
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input = {};
      try {
        input = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments || {};
      } catch {
        input = {};
      }
      content.push({ type: 'tool_use', id: tc.id || `toolu_${Math.random().toString(36).slice(2)}`, name: tc.function.name, input });
    }
  }

  return {
    id: `msg_${openAI.id || Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    model: openAI.model,
    content,
    stop_reason: mapFinishReason(openAI.choices[0].finish_reason),
    usage: {
      input_tokens: (openAI.usage && openAI.usage.prompt_tokens) || 0,
      output_tokens: (openAI.usage && openAI.usage.completion_tokens) || 0,
    },
  };
}

function mapFinishReason(reason) {
  if (reason === 'length') return 'max_tokens';
  if (reason === 'tool_calls') return 'tool_use';
  return 'end_turn'; // 'stop' and defaults
}

// ---- OpenAI -> Anthropic (streaming) ------------------------------------

// Build the opening Anthropic events for a streaming response. The text block
// (index 0) is always opened here; the tool_use block (index 1) is opened
// lazily in openAIChunkToAnthropicEvents only when the first tool_call delta
// arrives, so tool-less responses never advertise an empty tool_use block.
function anthropicStreamOpeners(openAIChunk) {
  const msgId = `msg_${openAIChunk.id || Math.random().toString(36).slice(2)}`;
  return [
    {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: openAIChunk.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: openAIChunk.usage?.prompt_tokens || 0, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
  ];
}

// Convert a single OpenAI completion chunk to Anthropic SSE events.
// `state` persists across chunks for this one response: it tracks whether the
// tool_use block (index 1) has been opened so its closing content_block_stop
// is only emitted when it was actually opened.
function openAIChunkToAnthropicEvents(chunk, state = {}) {
  const choice = chunk.choices[0];
  if (!choice) return [];
  const delta = choice.delta || {};
  const events = [];

  if (delta.content) {
    events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta.content } });
  }
  if (delta.tool_calls && delta.tool_calls.length) {
    for (const tc of delta.tool_calls) {
      const idx = 1;
      if (!state.toolOpened) {
        const id = tc.id || `toolu_${Math.random().toString(36).slice(2)}`;
        events.push({
          type: 'content_block_start',
          index: idx,
          content_block: { type: 'tool_use', id, name: tc.function?.name || '' },
        });
        state.toolOpened = true;
      }
      events.push({
        type: 'content_block_delta',
        index: idx,
        delta: {
          type: 'tool_use_delta',
          ...(tc.id ? { id: tc.id } : {}),
          ...(tc.function ? { name: tc.function.name || '' } : {}),
          ...(tc.function && tc.function.arguments
            ? { input: parseArguments(tc.function.arguments) }
            : {}),
        },
      });
    }
  }
  if (choice.finish_reason) {
    events.push({ type: 'content_block_stop', index: 0 });
    if (state.toolOpened) events.push({ type: 'content_block_stop', index: 1 });
    events.push({
      type: 'message_delta',
      delta: { stop_reason: mapFinishReason(choice.finish_reason), stop_sequence: null },
      usage: { output_tokens: chunk.usage?.completion_tokens || 0 },
    });
    events.push({ type: 'message_stop' });
  }
  return events;
}

function parseArguments(str) {
  try {
    const parsed = JSON.parse(str);
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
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
  openAIChunkToAnthropicEvents,
  anthropicStreamOpeners,
  openAIErrorToAnthropic,
  anthropicErrorToOpenAI,
};
