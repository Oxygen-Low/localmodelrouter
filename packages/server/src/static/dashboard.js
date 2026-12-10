'use strict';

// Server dashboard: login, pooled models + hosts, usage ("who used what"),
// and a chat/test tab to talk to a pooled model.

const els = {
  loginView: document.getElementById('login-view'),
  dashboardView: document.getElementById('dashboard-view'),
  loginForm: document.getElementById('login-form'),
  loginUsername: document.getElementById('login-username'),
  loginToken: document.getElementById('login-token'),
  tabLogin: document.getElementById('tab-login'),
  tabSignup: document.getElementById('tab-signup'),
  signupForm: document.getElementById('signup-form'),
  signupUsername: document.getElementById('signup-username'),
  signupKey: document.getElementById('signup-key'),
  signupResult: document.getElementById('signup-result'),
  newApiKey: document.getElementById('new-api-key'),
  copyApiKey: document.getElementById('copy-api-key'),
  gotoLogin: document.getElementById('goto-login'),
  userBadge: document.getElementById('user-badge'),
  logoutBtn: document.getElementById('logout-btn'),
  modelsBody: document.querySelector('#models-table tbody'),
  hostsBody: document.querySelector('#hosts-table tbody'),
  usageBody: document.querySelector('#usage-table tbody'),
  stats: document.getElementById('stats'),
  viewTabOverview: document.getElementById('view-tab-overview'),
  viewTabConfig: document.getElementById('view-tab-config'),
  viewTabUsers: document.getElementById('view-tab-users'),
  viewTabChat: document.getElementById('view-tab-chat'),
  viewOverview: document.getElementById('view-overview'),
  viewConfig: document.getElementById('view-config'),
  viewUsers: document.getElementById('view-users'),
  viewChat: document.getElementById('view-chat'),
  usersStats: document.getElementById('users-stats'),
  usersBody: document.querySelector('#users-table tbody'),
  remoteToggle: document.getElementById('remote-toggle'),
  remoteStatus: document.getElementById('remote-status'),
  remoteUrl: document.getElementById('remote-url'),
  remoteCopyUrl: document.getElementById('remote-copy-url'),
  remoteUrlWarning: document.getElementById('remote-url-warning'),
  remoteNote: document.getElementById('remote-note'),
  remoteKeyState: document.getElementById('remote-key-state'),
  remoteGenerateKey: document.getElementById('remote-generate-key'),
  remoteRevokeKey: document.getElementById('remote-revoke-key'),
  remoteKeyOut: document.getElementById('remote-key-out'),
  remoteKeyValue: document.getElementById('remote-key-value'),
  remoteCopyKey: document.getElementById('remote-copy-key'),
  remoteModels: document.getElementById('remote-models'),
  remoteModelsEmpty: document.getElementById('remote-models-empty'),
  remoteSaveModels: document.getElementById('remote-save-models'),
  remoteSaveStatus: document.getElementById('remote-save-status'),
  chatModel: document.getElementById('chat-model'),
  chatSystem: document.getElementById('chat-system'),
  chatLog: document.getElementById('chat-log'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  chatSend: document.getElementById('chat-send'),
  chatClear: document.getElementById('chat-clear'),
  chatStatus: document.getElementById('chat-status'),
};

let sessionToken = null; // server session cookie is sent automatically by fetch
let signedIn = false;

// Logs fetched on the 5s refresh and active requests fetched on the faster
// poll are kept here so each can re-render the other without re-fetching.
let lastLogs = [];
let lastActive = [];

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body.error && body.error.message) || `HTTP ${res.status}`);
  return body;
}

async function checkAuth() {
  try {
    const me = await api('/api/me');
    showDashboard(me.username);
    return true;
  } catch {
    return false;
  }
}

function showDashboard(username) {
  signedIn = true;
  els.loginView.classList.add('hidden');
  els.dashboardView.classList.remove('hidden');
  els.userBadge.textContent = `signed in as ${username}`;
  els.userBadge.classList.remove('hidden');
  els.logoutBtn.classList.remove('hidden');
  refresh();
}

els.loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: els.loginUsername.value.trim(),
        token: els.loginToken.value.trim(),
      }),
    });
    showDashboard(els.loginUsername.value.trim());
  } catch (err) {
    alert(err.message);
  }
});

// ---- Signup --------------------------------------------------------------

function showTab(name) {
  const signup = name === 'signup';
  els.tabLogin.classList.toggle('active', !signup);
  els.tabSignup.classList.toggle('active', signup);
  els.loginForm.classList.toggle('hidden', signup);
  els.signupForm.classList.toggle('hidden', !signup);
  els.signupResult.classList.add('hidden');
}

els.tabLogin.addEventListener('click', () => showTab('login'));
els.tabSignup.addEventListener('click', () => showTab('signup'));

els.signupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const result = await api('/api/signup', {
      method: 'POST',
      body: JSON.stringify({
        username: els.signupUsername.value.trim(),
        signupKey: els.signupKey.value.trim(),
      }),
    });
    els.signupForm.classList.add('hidden');
    els.signupResult.classList.remove('hidden');
    els.newApiKey.textContent = result.token;
    els.signupKey.value = '';
    // Remember the credentials so "Go to sign in" can prefill them.
    els.loginUsername.value = result.username;
    els.loginToken.value = result.token;
  } catch (err) {
    alert(err.message);
  }
});

async function copyText(text) {
  // navigator.clipboard only exists in secure contexts (HTTPS or localhost).
  // The dashboard is usually opened over plain HTTP on a LAN address, so fall
  // back to the legacy execCommand approach there.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

els.copyApiKey.addEventListener('click', async () => {
  const ok = await copyText(els.newApiKey.textContent);
  if (!ok) {
    // Select the key so the user can copy it manually.
    const range = document.createRange();
    range.selectNodeContents(els.newApiKey);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
  els.copyApiKey.textContent = ok ? 'Copied' : 'Press Ctrl+C';
  setTimeout(() => { els.copyApiKey.textContent = 'Copy'; }, 1500);
});

els.gotoLogin.addEventListener('click', () => showTab('login'));

els.logoutBtn.addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  location.reload();
});

function fmtTime(iso) {
  if (!iso) return 'n/a';
  const d = new Date(iso);
  return d.toLocaleTimeString();
}

function renderModels(hosts) {
  const map = new Map();
  for (const h of hosts) {
    for (const m of h.models || []) {
      if (!map.has(m.model)) map.set(m.model, { hosts: [], modality: m.modality || 'chat' });
      map.get(m.model).hosts.push(h);
    }
  }
  els.modelsBody.innerHTML = '';
  if (map.size === 0) {
    els.modelsBody.innerHTML = `<tr><td colspan="3" class="muted">No models hosted yet.</td></tr>`;
    return;
  }
  for (const [model, entry] of map) {
    const tr = document.createElement('tr');
    const modality = entry.modality !== 'chat'
      ? ` <span class="badge modality">${escapeHtml(entry.modality)}</span>`
      : '';
    tr.innerHTML = `<td><span class="tag">${escapeHtml(model)}</span>${modality}</td>
      <td>${entry.hosts.map((h) => `${escapeHtml(h.host)}:${h.port}`).join('<br/>')}</td>
      <td>${entry.hosts.every((h) => h.status === 'online')
        ? '<span class="badge online">online</span>'
        : '<span class="badge offline">mixed</span>'}</td>`;
    els.modelsBody.appendChild(tr);
  }
}

function renderHosts(hosts) {
  els.hostsBody.innerHTML = '';
  if (hosts.length === 0) {
    els.hostsBody.innerHTML = `<tr><td colspan="5" class="muted">No hosts registered.</td></tr>`;
    return;
  }
  for (const h of hosts) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escapeHtml(h.host)}</td>
      <td>${h.port}</td>
      <td>${(h.models || []).map((m) => `<span class="tag">${escapeHtml(m.model)}</span>${m.modality && m.modality !== 'chat' ? ` <span class="badge modality">${escapeHtml(m.modality)}</span>` : ''}`).join(' ')}</td>
      <td>${fmtTime(h.lastSeen)}</td>
      <td><span class="badge ${escapeAttr(h.status)}">${escapeAttr(h.status)}</span></td>`;
    els.hostsBody.appendChild(tr);
  }
}

function renderUsage(logs, active = []) {
  lastLogs = logs;
  lastActive = active;
  if (active.length === 0 && logs.length === 0) {
    els.usageBody.innerHTML = `<tr><td colspan="9" class="muted">No usage recorded yet.</td></tr>`;
    return;
  }
  els.usageBody.innerHTML = '';
  // Active (in-flight) requests go first: usage appears newest-at-top, and a
  // request being generated right now is the newest thing on the board.
  for (const req of active) els.usageBody.appendChild(activeRow(req));
  for (const log of logs) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${fmtTime(log.timestamp)}</td>
      <td>${escapeHtml(log.username || 'n/a')}</td>
      <td><span class="tag">${escapeHtml(log.model || 'n/a')}</span></td>
      <td>${escapeHtml(log.host || 'n/a')}</td>
      <td>${escapeAttr(log.format || 'n/a')}</td>
      <td>${escapeHtml(log.usage || 'n/a')}</td>
      <td>${log.input_tokens ?? 'n/a'}</td>
      <td>${log.size ?? 'n/a'}</td>
      <td>${escapeHtml(log.status ?? 'n/a')}</td>`;
    els.usageBody.appendChild(tr);
  }
}

// One in-flight row. The spinner is the whole Status cell and spins (via CSS)
// until the next poll drops the row.
function activeRow(req) {
  const tr = document.createElement('tr');
  tr.className = 'active-request';
  tr.innerHTML = `<td>${fmtTime(req.startedAt)}</td>
    <td>${escapeHtml(req.username || 'n/a')}</td>
    <td><span class="tag">${escapeHtml(req.model || 'n/a')}</span></td>
    <td>${escapeHtml(req.host || 'n/a')}</td>
    <td>${escapeAttr(req.format || 'n/a')}</td>
    <td>${escapeHtml(req.usage || 'n/a')}</td>
    <td>n/a</td>
    <td>n/a</td>
    <td class="active-status">${spinnerHtml()}</td>`;
  return tr;
}

function spinnerHtml() {
  return `<span class="spinner" aria-label="generating"></span>`;
}

// ---- Users view ----------------------------------------------------------

// Compact token/count label: 999, 1.2k, 15k, 3.4m, 2b, 1t.
function fmtShort(n) {
  const value = Number(n) || 0;
  if (Math.abs(value) < 1000) return String(Math.round(value));
  const units = ['k', 'm', 'b', 't'];
  let scaled = value;
  let unit = -1;
  while (Math.abs(scaled) >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit++;
  }
  let rounded = Math.abs(scaled) < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  // Rounding can push 999,999 to 1000k; step up a unit so it reads 1m.
  if (Math.abs(rounded) >= 1000 && unit < units.length - 1) {
    rounded = Math.round((rounded / 1000) * 10) / 10;
    unit++;
  }
  return `${rounded}${units[unit]}`;
}

function fmtDate(iso) {
  if (!iso) return 'n/a';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'n/a' : d.toLocaleDateString();
}

function renderUsers(users) {
  const totals = users.reduce(
    (acc, u) => ({
      requests: acc.requests + (u.requests || 0),
      inputTokens: acc.inputTokens + (u.inputTokens || 0),
      outputTokens: acc.outputTokens + (u.outputTokens || 0),
    }),
    { requests: 0, inputTokens: 0, outputTokens: 0 }
  );

  els.usersStats.innerHTML = `
    <div class="stat"><div class="num">${users.length}</div><div class="lbl">Accounts</div></div>
    <div class="stat"><div class="num">${fmtShort(totals.requests)}</div><div class="lbl">Total requests</div></div>
    <div class="stat"><div class="num">${fmtShort(totals.inputTokens)}</div><div class="lbl">Input tokens</div></div>
    <div class="stat"><div class="num">${fmtShort(totals.outputTokens)}</div><div class="lbl">Output tokens</div></div>`;

  els.usersBody.innerHTML = '';
  if (users.length === 0) {
    els.usersBody.innerHTML = `<tr><td colspan="5" class="muted">No accounts yet.</td></tr>`;
    return;
  }
  for (const u of users) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><span class="tag">${escapeHtml(u.username || 'n/a')}</span></td>
      <td>${escapeHtml(fmtDate(u.createdAt))}</td>
      <td>${fmtShort(u.requests)}</td>
      <td>${fmtShort(u.inputTokens)}</td>
      <td>${fmtShort(u.outputTokens)}</td>`;
    els.usersBody.appendChild(tr);
  }
}

// ---- Dashboard view tabs -------------------------------------------------

function showViewTab(name) {
  els.viewTabOverview.classList.toggle('active', name === 'overview');
  els.viewTabConfig.classList.toggle('active', name === 'config');
  els.viewTabUsers.classList.toggle('active', name === 'users');
  els.viewTabChat.classList.toggle('active', name === 'chat');
  els.viewOverview.classList.toggle('hidden', name !== 'overview');
  els.viewConfig.classList.toggle('hidden', name !== 'config');
  els.viewUsers.classList.toggle('hidden', name !== 'users');
  els.viewChat.classList.toggle('hidden', name !== 'chat');
  if (name === 'chat') els.chatInput.focus();
  if (name === 'config') loadRemote();
}

els.viewTabOverview.addEventListener('click', () => showViewTab('overview'));
els.viewTabConfig.addEventListener('click', () => showViewTab('config'));
els.viewTabUsers.addEventListener('click', () => showViewTab('users'));
els.viewTabChat.addEventListener('click', () => showViewTab('chat'));

// ---- Chat / test ---------------------------------------------------------

const chat = {
  history: [], // [{ role, content }] sent back to the model
  streaming: false,
  controller: null,
  modelsSignature: null,
  modelModalities: new Map(), // model -> chat|image|audio|video
};

function renderChatModels(hosts) {
  const modalities = new Map();
  for (const h of hosts) {
    if (h.status !== 'online') continue;
    for (const m of h.models || []) {
      if (m.model && !modalities.has(m.model)) modalities.set(m.model, m.modality || 'chat');
    }
  }
  const models = [...modalities.keys()].sort();
  const signature = models.map((id) => `${id}:${modalities.get(id)}`).join('\n');
  if (signature === chat.modelsSignature) return;
  chat.modelsSignature = signature;
  chat.modelModalities = modalities;

  const previous = els.chatModel.value;
  els.chatModel.innerHTML = '';
  if (models.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No online models';
    els.chatModel.appendChild(opt);
    els.chatModel.disabled = true;
  } else {
    for (const id of models) {
      const modality = modalities.get(id);
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = modality === 'chat' ? id : `${id} (${modality})`;
      els.chatModel.appendChild(opt);
    }
    els.chatModel.disabled = false;
    if (models.includes(previous)) els.chatModel.value = previous;
  }
  updateChatControls();
}

function selectedModality() {
  return chat.modelModalities.get(els.chatModel.value) || 'chat';
}

function updateChatControls() {
  els.chatSend.disabled = chat.streaming || els.chatModel.disabled || !els.chatModel.value;
  els.chatSend.textContent = chat.streaming ? 'Sending…' : 'Send';
  const modality = selectedModality();
  els.chatInput.placeholder = modality === 'chat'
    ? 'Type a message… Enter to send, Shift+Enter for a new line'
    : modality === 'image'
      ? 'Describe the image to generate…'
      : modality === 'audio'
        ? 'Text to speak…'
        : 'Describe the video to generate…';
  const systemBox = els.chatSystem.closest('details');
  if (systemBox) systemBox.classList.toggle('hidden', modality !== 'chat');
}

function scrollChat() {
  const log = els.chatLog;
  // Follow the stream only while the user is already near the bottom.
  if (log.scrollHeight - log.scrollTop - log.clientHeight < 80) log.scrollTop = log.scrollHeight;
}

function addChatBubble(className, text) {
  const empty = els.chatLog.querySelector('.chat-empty');
  if (empty) empty.remove();
  const bubble = document.createElement('div');
  bubble.className = `msg ${className}`;
  bubble.textContent = text;
  els.chatLog.appendChild(bubble);
  scrollChat();
  return bubble;
}

// Assistant turns may carry a reasoning panel above the answer. The panel is
// hidden until the first reasoning delta, shimmers while reasoning streams,
// and collapses once the answer starts.
function addAssistantBubble() {
  const empty = els.chatLog.querySelector('.chat-empty');
  if (empty) empty.remove();

  const bubble = document.createElement('div');
  bubble.className = 'msg assistant typing';

  const reasoning = document.createElement('details');
  reasoning.className = 'reasoning hidden';
  reasoning.open = true;
  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.className = 'reasoning-label';
  label.textContent = 'Reasoning…';
  summary.appendChild(label);
  reasoning.appendChild(summary);
  const reasoningText = document.createElement('div');
  reasoningText.className = 'reasoning-text';
  // A single text node: appendData is O(1) per delta, unlike rewriting
  // textContent for the whole (potentially long) reasoning on every chunk.
  const reasoningNode = document.createTextNode('');
  reasoningText.appendChild(reasoningNode);
  reasoning.appendChild(reasoningText);

  const answer = document.createElement('div');
  answer.className = 'answer';

  bubble.append(reasoning, answer);
  els.chatLog.appendChild(bubble);
  scrollChat();
  return {
    bubble,
    reasoning,
    label,
    reasoningText,
    reasoningNode,
    answer,
    reasoningStartedAt: null,
    reasoningDone: false,
  };
}

function startReasoning(turn) {
  if (turn.reasoningStartedAt != null) return;
  turn.reasoningStartedAt = performance.now();
  turn.reasoning.classList.remove('hidden');
  turn.reasoningText.classList.add('streaming');
  turn.label.classList.add('streaming');
}

function finishReasoning(turn, { collapse = true } = {}) {
  if (turn.reasoningStartedAt == null || turn.reasoningDone) return;
  turn.reasoningDone = true;
  turn.reasoningText.classList.remove('streaming');
  turn.label.classList.remove('streaming');
  const seconds = ((performance.now() - turn.reasoningStartedAt) / 1000).toFixed(1);
  turn.label.textContent = `Reasoning · ${seconds}s`;
  if (collapse) turn.reasoning.open = false;
}

// Keep the reasoning box pinned to its newest text while it streams, unless
// the user scrolled up to read earlier reasoning.
function followReasoning(turn) {
  const el = turn.reasoningText;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) el.scrollTop = el.scrollHeight;
}

function resetChat() {
  if (chat.controller) chat.controller.abort();
  chat.history = [];
  chat.streaming = false;
  chat.controller = null;
  els.chatLog.innerHTML = '<p class="muted chat-empty">Pick a model, then send a message to test the pool.</p>';
  els.chatStatus.textContent = '';
  updateChatControls();
}

els.chatClear.addEventListener('click', resetChat);
els.chatModel.addEventListener('change', updateChatControls);

els.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendChat();
});

els.chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.chatForm.requestSubmit();
  }
});

async function sendChat() {
  if (chat.streaming) return;
  const text = els.chatInput.value.trim();
  const model = els.chatModel.value;
  if (!text) return;
  if (!model) {
    els.chatStatus.textContent = 'No online model to talk to.';
    return;
  }
  const modality = selectedModality();
  if (modality !== 'chat') return sendMedia(model, modality, text);

  els.chatInput.value = '';
  chat.history.push({ role: 'user', content: text });
  addChatBubble('user', text);

  const messages = [];
  const system = els.chatSystem.value.trim();
  if (system) messages.push({ role: 'system', content: system });
  messages.push(...chat.history);

  const turn = addAssistantBubble();
  let answer = '';
  const controller = new AbortController();
  chat.streaming = true;
  chat.controller = controller;
  els.chatStatus.innerHTML = spinnerHtml();
  updateChatControls();

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ model, messages, stream: true }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body.error && body.error.message) || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.error) throw new Error(chunk.error.message || 'upstream error');
        const delta = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
        if (delta) {
          // The /api/chat path is OpenAI passthrough, so accept the common
          // reasoning field names different local servers use.
          const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
          if (typeof reasoning === 'string' && reasoning.length) {
            startReasoning(turn);
            turn.reasoningNode.appendData(reasoning);
            followReasoning(turn);
            scrollChat();
          }
          if (delta.content) {
            finishReasoning(turn);
            answer += delta.content;
            turn.answer.textContent = answer;
            turn.bubble.classList.remove('typing');
            scrollChat();
          }
        }
      }
    }

    if (chat.controller !== controller) return; // cleared while streaming
    turn.bubble.classList.remove('typing');
    // No answer arrived: keep the completed reasoning readable.
    finishReasoning(turn, { collapse: false });
    if (answer) {
      chat.history.push({ role: 'assistant', content: answer });
      els.chatStatus.textContent = '';
    } else {
      chat.history.pop(); // nothing was answered; forget the user message
      if (turn.reasoningStartedAt == null) turn.bubble.remove();
      addChatBubble('error', 'The model returned an empty response.');
    }
  } catch (err) {
    turn.bubble.classList.remove('typing');
    if (err.name === 'AbortError') {
      turn.bubble.remove(); // Clear already reset the conversation
    } else if (chat.controller === controller) {
      finishReasoning(turn, { collapse: false });
      if (answer) {
        chat.history.push({ role: 'assistant', content: answer });
      } else {
        chat.history.pop();
        if (turn.reasoningStartedAt == null) turn.bubble.remove();
      }
      addChatBubble('error', err.message || String(err));
      els.chatStatus.textContent = '';
    }
  } finally {
    if (chat.controller === controller) {
      chat.streaming = false;
      chat.controller = null;
      updateChatControls();
    }
  }
}

// ---- Media generation (image / audio / video) ---------------------------

// Media models return a payload instead of a token stream: JSON with a URL or
// base64 blob for images/video, or raw audio bytes for speech. Render whichever
// arrives as the matching element inside the chat log.
async function sendMedia(model, modality, promptText) {
  els.chatInput.value = '';
  addChatBubble('user', promptText);
  const bubble = addChatBubble('assistant', '');
  bubble.classList.add('typing');
  els.chatStatus.innerHTML = spinnerHtml();

  const controller = new AbortController();
  chat.streaming = true;
  chat.controller = controller;
  updateChatControls();

  try {
    const body = { model };
    if (modality === 'audio') {
      body.input = promptText;
      body.voice = 'alloy';
      body.response_format = 'mp3';
    } else {
      body.prompt = promptText;
      if (modality === 'image') body.response_format = 'b64_json';
    }
    const res = await fetch(`/api/generate/${modality}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err.error && err.error.message) || `HTTP ${res.status}`);
    }
    const node = await mediaNodeFromResponse(modality, res);
    bubble.classList.remove('typing');
    bubble.textContent = '';
    bubble.appendChild(node);
    els.chatStatus.textContent = '';
  } catch (err) {
    bubble.classList.remove('typing');
    bubble.className = 'msg error';
    bubble.textContent = err.name === 'AbortError' ? 'Generation cancelled.' : err.message || String(err);
    els.chatStatus.textContent = '';
  } finally {
    if (chat.controller === controller) {
      chat.streaming = false;
      chat.controller = null;
      updateChatControls();
    }
  }
}

async function mediaNodeFromResponse(modality, res) {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = await res.json();
    const item = (payload && Array.isArray(payload.data) && payload.data[0]) || payload || {};
    const base64 = item.b64_json || item.audio;
    const mime = modality === 'image' ? 'image/png' : modality === 'audio' ? 'audio/mpeg' : 'video/mp4';
    const src = base64
      ? `data:${mime};base64,${base64}`
      : item.url || item.video_url || item.audio_url;
    if (!src) throw new Error('The host returned no media URL or payload.');
    return mediaNode(modality, src);
  }
  // Binary payload (speech): keep the bytes in a blob URL and release it once
  // the element has consumed it.
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const node = mediaNode(modality, url);
  node.addEventListener(modality === 'image' ? 'load' : 'loadedmetadata', () => URL.revokeObjectURL(url), { once: true });
  return node;
}

function mediaNode(modality, src) {
  if (modality === 'image') {
    const img = document.createElement('img');
    img.className = 'gen-media';
    img.alt = 'Generated image';
    img.src = src;
    return img;
  }
  if (modality === 'audio') {
    const audio = document.createElement('audio');
    audio.className = 'gen-media';
    audio.controls = true;
    audio.src = src;
    return audio;
  }
  const video = document.createElement('video');
  video.className = 'gen-media';
  video.controls = true;
  video.src = src;
  return video;
}

// ---- Remote access -------------------------------------------------------

const remotePanel = { data: null, poll: null };

function describeRemote(data) {
  if (!data.enabled) return 'Remote access is off.';
  if (data.status === 'running') return data.stable ? 'Remote access is live (stable URL).' : 'Remote access is live.';
  if (data.status === 'failed') return `Remote access failed: ${data.error || 'unknown error'}`;
  return 'Starting the tunnel…';
}

function renderRemote(data) {
  remotePanel.data = data;
  els.remoteToggle.textContent = data.enabled ? 'Disable remote access' : 'Enable remote access';
  els.remoteToggle.dataset.enabled = data.enabled ? '1' : '0';
  els.remoteStatus.textContent = describeRemote(data);
  els.remoteUrl.textContent = data.url || 'n/a';
  els.remoteCopyUrl.classList.toggle('hidden', !data.url);

  if (data.urlChanged && data.previousUrl) {
    els.remoteUrlWarning.textContent =
      `The quick tunnel URL changed after a restart (it was ${data.previousUrl}). ` +
      'Clients still pointed at the old URL stop working.';
    els.remoteUrlWarning.classList.remove('hidden');
  } else {
    els.remoteUrlWarning.classList.add('hidden');
  }

  els.remoteNote.textContent = !data.enabled
    ? ''
    : data.stable
      ? 'This tunnel uses a named hostname, so the URL survives restarts and auto-updates. Point clients at ANTHROPIC_BASE_URL or OPENAI_BASE_URL, with your remote key as the bearer token.'
      : 'Quick tunnels get a new hostname every time the server restarts, including auto-updates. Set CLOUDFLARE_TUNNEL_TOKEN and REMOTE_PUBLIC_URL to keep one permanent URL.';

  els.remoteKeyState.textContent = data.hasKey ? 'a remote key is active' : 'no remote key yet';

  const selected = new Set(data.models || []);
  const options = data.availableModels || [];
  els.remoteModels.innerHTML = '';
  els.remoteModelsEmpty.classList.toggle('hidden', options.length > 0);
  for (const id of options) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = id;
    box.checked = selected.has(id);
    label.appendChild(box);
    label.appendChild(document.createTextNode(id));
    els.remoteModels.appendChild(label);
  }

  // Keep polling while a tunnel is still coming up.
  if (remotePanel.poll) {
    clearInterval(remotePanel.poll);
    remotePanel.poll = null;
  }
  if (data.enabled && data.status !== 'running' && data.status !== 'failed') {
    remotePanel.poll = setInterval(loadRemote, 2500);
  }
}

async function loadRemote() {
  try {
    renderRemote(await api('/api/remote'));
  } catch (err) {
    els.remoteStatus.textContent = err.message;
  }
}

els.remoteToggle.addEventListener('click', async () => {
  const enabling = els.remoteToggle.dataset.enabled !== '1';
  els.remoteToggle.disabled = true;
  els.remoteStatus.textContent = enabling ? 'Starting the tunnel…' : 'Stopping…';
  try {
    renderRemote(await api(enabling ? '/api/remote/enable' : '/api/remote/disable', { method: 'POST' }));
  } catch (err) {
    els.remoteStatus.textContent = err.message;
  } finally {
    els.remoteToggle.disabled = false;
  }
});

els.remoteGenerateKey.addEventListener('click', async () => {
  try {
    const result = await api('/api/remote/key', { method: 'POST' });
    els.remoteKeyValue.textContent = result.key;
    els.remoteKeyOut.classList.remove('hidden');
    renderRemote(result.remote);
  } catch (err) {
    alert(err.message);
  }
});

els.remoteRevokeKey.addEventListener('click', async () => {
  if (!confirm('Revoke your remote key? Any client using it stops working immediately.')) return;
  try {
    const result = await api('/api/remote/key', { method: 'DELETE' });
    els.remoteKeyOut.classList.add('hidden');
    els.remoteKeyValue.textContent = '';
    renderRemote(result.remote);
  } catch (err) {
    alert(err.message);
  }
});

els.remoteSaveModels.addEventListener('click', async () => {
  const models = [...els.remoteModels.querySelectorAll('input[type="checkbox"]')]
    .filter((box) => box.checked)
    .map((box) => box.value);
  els.remoteSaveModels.disabled = true;
  try {
    const result = await api('/api/remote/models', {
      method: 'PUT',
      body: JSON.stringify({ models }),
    });
    els.remoteSaveStatus.textContent = `Saved ${result.models.length} model(s).`;
    renderRemote(result.remote);
  } catch (err) {
    els.remoteSaveStatus.textContent = err.message;
  } finally {
    els.remoteSaveModels.disabled = false;
    setTimeout(() => { els.remoteSaveStatus.textContent = ''; }, 2500);
  }
});

els.remoteCopyUrl.addEventListener('click', async () => {
  const ok = await copyText(els.remoteUrl.textContent);
  els.remoteCopyUrl.textContent = ok ? 'Copied' : 'Press Ctrl+C';
  setTimeout(() => { els.remoteCopyUrl.textContent = 'Copy'; }, 1500);
});

els.remoteCopyKey.addEventListener('click', async () => {
  const ok = await copyText(els.remoteKeyValue.textContent);
  els.remoteCopyKey.textContent = ok ? 'Copied' : 'Press Ctrl+C';
  setTimeout(() => { els.remoteCopyKey.textContent = 'Copy'; }, 1500);
});

async function refresh() {
  if (!signedIn) return;
  try {
    const [hostsRes, usageRes, usersRes] = await Promise.all([
      api('/api/hosts'),
      api('/api/usage?limit=10'),
      api('/api/users'),
    ]);
    const hosts = hostsRes.hosts || [];
    renderModels(hosts);
    renderHosts(hosts);
    renderUsage(usageRes.logs || [], lastActive);
    renderUsers(usersRes.users || []);
    renderChatModels(hosts);

    const online = hosts.filter((h) => h.status === 'online').length;
    const models = new Set();
    for (const h of hosts) for (const m of h.models || []) models.add(m.model);
    els.stats.innerHTML = `
      <div class="stat"><div class="num">${online}</div><div class="lbl">Online hosts</div></div>
      <div class="stat"><div class="num">${models.size}</div><div class="lbl">Pooled models</div></div>
      <div class="stat"><div class="num">${usageRes.logs.length}</div><div class="lbl">Requests logged</div></div>`;
  } catch (err) {
    console.error(err);
  }
}

setInterval(refresh, 5000);

// Active requests change faster than the rest of the board, so poll them more
// frequently. Re-renders using the last-known logs (fetched by refresh()).
async function refreshActive() {
  if (!signedIn) return;
  try {
    const res = await api('/api/usage/active');
    lastActive = res.active || [];
    renderUsage(lastLogs, lastActive);
  } catch (err) {
    console.error(err);
  }
}
setInterval(refreshActive, 1500);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

checkAuth().then((ok) => {
  if (!ok) {
    els.loginView.classList.remove('hidden');
    els.dashboardView.classList.add('hidden');
  }
});
