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
  viewTabChat: document.getElementById('view-tab-chat'),
  viewOverview: document.getElementById('view-overview'),
  viewChat: document.getElementById('view-chat'),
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
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleTimeString();
}

function renderModels(hosts) {
  const map = new Map();
  for (const h of hosts) {
    for (const m of h.models || []) {
      if (!map.has(m.model)) map.set(m.model, []);
      map.get(m.model).push(h);
    }
  }
  els.modelsBody.innerHTML = '';
  if (map.size === 0) {
    els.modelsBody.innerHTML = `<tr><td colspan="3" class="muted">No models hosted yet.</td></tr>`;
    return;
  }
  for (const [model, hs] of map) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><span class="tag">${escapeHtml(model)}</span></td>
      <td>${hs.map((h) => `${escapeHtml(h.host)}:${h.port}`).join('<br/>')}</td>
      <td>${hs.every((h) => h.status === 'online')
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
      <td>${(h.models || []).map((m) => `<span class="tag">${escapeHtml(m.model)}</span>`).join('')}</td>
      <td>${fmtTime(h.lastSeen)}</td>
      <td><span class="badge ${escapeAttr(h.status)}">${escapeAttr(h.status)}</span></td>`;
    els.hostsBody.appendChild(tr);
  }
}

function renderUsage(logs) {
  els.usageBody.innerHTML = '';
  if (logs.length === 0) {
    els.usageBody.innerHTML = `<tr><td colspan="8" class="muted">No usage recorded yet.</td></tr>`;
    return;
  }
  for (const log of logs) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${fmtTime(log.timestamp)}</td>
      <td>${escapeHtml(log.username || '—')}</td>
      <td><span class="tag">${escapeHtml(log.model || '—')}</span></td>
      <td>${escapeHtml(log.host || '—')}</td>
      <td>${escapeAttr(log.format || '—')}</td>
      <td>${log.input_tokens ?? '—'}</td>
      <td>${log.size ?? '—'}</td>
      <td>${escapeHtml(log.status ?? '—')}</td>`;
    els.usageBody.appendChild(tr);
  }
}

// ---- Dashboard view tabs -------------------------------------------------

function showViewTab(name) {
  const chat = name === 'chat';
  els.viewTabOverview.classList.toggle('active', !chat);
  els.viewTabChat.classList.toggle('active', chat);
  els.viewOverview.classList.toggle('hidden', chat);
  els.viewChat.classList.toggle('hidden', !chat);
  if (chat) els.chatInput.focus();
}

els.viewTabOverview.addEventListener('click', () => showViewTab('overview'));
els.viewTabChat.addEventListener('click', () => showViewTab('chat'));

// ---- Chat / test ---------------------------------------------------------

const chat = {
  history: [], // [{ role, content }] sent back to the model
  streaming: false,
  controller: null,
  modelsSignature: null,
};

function renderChatModels(hosts) {
  const models = [];
  for (const h of hosts) {
    if (h.status !== 'online') continue;
    for (const m of h.models || []) {
      if (m.model && !models.includes(m.model)) models.push(m.model);
    }
  }
  models.sort();
  const signature = models.join('\n');
  if (signature === chat.modelsSignature) return;
  chat.modelsSignature = signature;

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
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      els.chatModel.appendChild(opt);
    }
    els.chatModel.disabled = false;
    if (models.includes(previous)) els.chatModel.value = previous;
  }
  updateChatControls();
}

function updateChatControls() {
  els.chatSend.disabled = chat.streaming || els.chatModel.disabled || !els.chatModel.value;
  els.chatSend.textContent = chat.streaming ? 'Sending…' : 'Send';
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
  els.chatStatus.textContent = `Streaming from ${model}…`;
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

async function refresh() {
  if (!signedIn) return;
  try {
    const [hostsRes, usageRes] = await Promise.all([
      api('/api/hosts'),
      api('/api/usage?limit=200'),
    ]);
    const hosts = hostsRes.hosts || [];
    renderModels(hosts);
    renderHosts(hosts);
    renderUsage(usageRes.logs || []);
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
