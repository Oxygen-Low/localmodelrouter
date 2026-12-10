'use strict';

/**
 * Guess what a model was used for from the shape of the request.
 *
 * Coding agents are recognizable from their prompts: they usually introduce
 * themselves ("You are Cline, ..."), and often ship a distinctive tool set.
 * The classifier therefore looks at the prompt text first, then at the tool
 * names, and finally falls back to:
 *
 *   Agentic - tools were offered or used (usually coding)
 *   Chat    - no tools at all
 */

const USAGE_AGENTIC = 'Agentic';
const USAGE_CHAT = 'Chat';

// Only the start of a request is inspected: agent identities live in the
// system prompt or the first user turn, and enormous tool results (whole
// files, command output) must not slow down logging.
const MAX_TEXT = 20000;

// Tool names are compared after lowercasing and stripping punctuation so
// "TodoWrite", "todo_write" and "todo-write" all become "todowrite".
function normalizeToolName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// weight 2 = identity sentence ("You are X"), weight 1 = passing mention.
// `identity` marks the "You are ..." form: only that form counts as a strong
// signal in the conversation, since users often list agent names when asking
// about them.
const AGENTS = [
  {
    name: 'Claude code',
    signatures: [
      { re: /you are claude code\b/i, weight: 2, identity: true },
      { re: /anthropic'?s official cli/i, weight: 2 },
      { re: /\bclaude[- ]code\b/i, weight: 1 },
    ],
    tools: ['multiedit', 'bashoutput', 'killbash', 'notebookread', 'notebookedit'],
  },
  {
    name: 'Opencode',
    signatures: [
      { re: /you are opencode\b/i, weight: 2, identity: true },
      { re: /\bopencode\b/i, weight: 1 },
    ],
    tools: ['todoread', 'lspdiagnostics'],
  },
  {
    name: 'Openhands',
    signatures: [
      { re: /you are openhands?\b/i, weight: 2, identity: true },
      { re: /\bopenhands?\b/i, weight: 1 },
    ],
    tools: ['executebash', 'strreplaceeditor', 'executeipythoncell', 'tasktracker'],
  },
  {
    name: 'Qwen Code',
    signatures: [
      { re: /you are qwen code\b/i, weight: 2, identity: true },
      { re: /\bqwen[- ]code\b/i, weight: 1 },
    ],
    tools: ['runshellcommand', 'searchfilecontent', 'savememory', 'listdirectory'],
  },
  {
    name: 'Cline',
    signatures: [
      { re: /you are cline\b/i, weight: 2, identity: true },
      { re: /\bcline\b/i, weight: 1 },
    ],
    tools: [
      'attemptcompletion',
      'askfollowupquestion',
      'replaceinfile',
      'planmoderespond',
      'usemcptool',
      'accessmcpresource',
      'loadmcpdocumentation',
    ],
  },
  {
    name: 'Codex CLI',
    signatures: [
      { re: /you are codex\b/i, weight: 2, identity: true },
      { re: /\bcodex cli\b/i, weight: 2 },
      { re: /\bcodex\b/i, weight: 1 },
    ],
    tools: ['applypatch', 'updateplan', 'viewimage'],
  },
  {
    name: 'Hermes agent',
    signatures: [
      { re: /you are hermes\b/i, weight: 2, identity: true },
      { re: /\bhermes agent\b/i, weight: 2 },
      { re: /\bhermes\b/i, weight: 1 },
    ],
    tools: [],
  },
];

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      if (typeof block === 'string') parts.push(block);
      continue;
    }
    if (typeof block.text === 'string') parts.push(block.text);
    else if (typeof block.content === 'string') parts.push(block.content);
    else if (Array.isArray(block.content)) parts.push(textFromContent(block.content));
  }
  return parts.join('\n');
}

// Split the request text into the system prompt (strong signal) and the rest
// of the conversation (weak signal: users often talk *about* agents).
function collectText(body) {
  const system = [];
  const prompt = [];
  if (body.system != null) system.push(textFromContent(body.system));
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message || typeof message !== 'object') continue;
    const text = textFromContent(message.content);
    if (!text) continue;
    if (message.role === 'system' || message.role === 'developer') system.push(text);
    else prompt.push(text);
  }
  return {
    system: system.join('\n').slice(0, MAX_TEXT),
    prompt: prompt.join('\n').slice(0, MAX_TEXT),
  };
}

function collectToolNames(body) {
  const names = new Set();
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (!tool || typeof tool !== 'object') continue;
    const name = tool.name || (tool.function && tool.function.name);
    if (name) names.add(normalizeToolName(name));
  }
  for (const fn of Array.isArray(body.functions) ? body.functions : []) {
    if (fn && fn.name) names.add(normalizeToolName(fn.name));
  }
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message || typeof message !== 'object') continue;
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const name = call && call.function && call.function.name;
      if (name) names.add(normalizeToolName(name));
    }
    if (message.function_call && message.function_call.name) {
      names.add(normalizeToolName(message.function_call.name));
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && block.type === 'tool_use' && block.name) {
          names.add(normalizeToolName(block.name));
        }
      }
    }
  }
  return names;
}

function toolsMentioned(body) {
  if (Array.isArray(body.tools) && body.tools.length) return true;
  if (Array.isArray(body.functions) && body.functions.length) return true;
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'tool') return true;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) return true;
    if (message.function_call) return true;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && (block.type === 'tool_use' || block.type === 'tool_result')) return true;
      }
    }
  }
  return false;
}

/**
 * @param {object} request  Anthropic Messages or OpenAI Chat Completions body.
 * @returns {string} one of the agent names, "Agentic", or "Chat".
 */
function classifyUsage(request) {
  const body = request && typeof request === 'object' ? request : {};
  const { system, prompt } = collectText(body);

  // 1. The prompt: identity sentences in the system prompt score highest,
  //    passing mentions in the conversation are almost ignorable.
  let best = null;
  for (const agent of AGENTS) {
    let score = 0;
    for (const sig of agent.signatures) {
      if (sig.re.test(system)) score += sig.weight * 5;
      if (sig.re.test(prompt)) score += sig.identity ? 4 : 1;
    }
    if (score >= 4 && (!best || score > best.score)) best = { name: agent.name, score };
  }
  if (best) return best.name;

  // 2. The tools, when the prompt does not say who is calling.
  const toolNames = collectToolNames(body);
  if (toolNames.size) {
    let bestTool = null;
    for (const agent of AGENTS) {
      const matches = agent.tools.filter((tool) => toolNames.has(tool)).length;
      if (matches && (!bestTool || matches > bestTool.matches)) {
        bestTool = { name: agent.name, matches };
      }
    }
    if (bestTool) return bestTool.name;
  }

  // 3. No recognizable agent: tool calling is agentic, otherwise chat.
  return toolsMentioned(body) ? USAGE_AGENTIC : USAGE_CHAT;
}

module.exports = { classifyUsage, USAGE_AGENTIC, USAGE_CHAT };
