'use strict';

// Client UI: first-run connect, model hosting toggles, and a built-in chat.

const els = {
  connectView: document.getElementById('connect-view'),
  mainView: document.getElementById('main-view'),
  connectForm: document.getElementById('connect-form'),
  serverIp: document.getElementById('server-ip'),
  serverPort: document.getElementById('server-port'),
  username: document.getElementById('username'),
  apiKey: document.getElementById('api-key'),
  status: document.getElementById('conn-status'),
  hostIp: document.getElementById('host-ip'),
  hostPort: document.getElementById('host-port'),
  serverUrl: document.getElementById('server-url'),
  shareUrl: document.getElementById('share-url'),
  shareToken: document.getElementById('share-token'),
  copyUrl: document.getElementById('copy-url'),
  copyToken: document.getElementById('copy-token'),
  logoutBtn: document.getElementById('logout-btn'),
  modelsList: document.getElementById('models-list'),
  detectedNote: document.getElementById('detected-note'),
  chatOutput: document.getElementById('chat-output'),
  chatModel: document.getElementById('chat-model'),
  chatInput: document.getElementById('chat-input'),
  chatForm: document.getElementById('chat-form'),
};

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      typeof body.error === 'string'
        ? body.error
        : body.error && body.error.message;
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return body;
}

async function init() {
  let status;
  try {
    status = await api('/api/config/status');
  } catch {
    els.connectView.classList.remove('hidden');
    return;
  }
  if (status.serverIp) {
    showMain(status);
  } else {
    els.connectView.classList.remove('hidden');
  }
}

function showMain(status) {
  els.connectView.classList.add('hidden');
  els.mainView.classList.remove('hidden');
  els.hostIp.textContent = status.hostIp;
  els.hostPort.textContent = status.hostPort || 8090;
  const serverUrl = status.serverPort ? `http://${status.serverIp}:${status.serverPort}` : `http://${status.serverIp}`;
  els.serverUrl.textContent = serverUrl;
  els.shareUrl.textContent = serverUrl;
  els.shareToken.textContent = `${serverUrl}/v1/messages` + (status.apiKey ? `  (token: ${status.apiKey}…)` : '');
  populateHosted(status.hostedModels);
  populateChatModels(status);
  refreshDetected();
}

function updateStatus(status) {
  els.status.textContent = status.status === 'online'
    ? `online → ${status.serverIp}${status.serverPort ? ':' + status.serverPort : ''}`
    : `disconnected${status.lastError ? ` (${status.lastError})` : ''}`;
  els.status.className = 'status ' + status.status;
}

// ---- Connect form --------------------------------------------------------

els.connectForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/config/server', {
      method: 'POST',
      body: JSON.stringify({
        serverIp: els.serverIp.value.trim(),
        serverPort: els.serverPort.value.trim() || null,
        username: els.username.value.trim(),
        apiKey: els.apiKey.value.trim(),
      }),
    });
    location.reload();
  } catch (err) {
    alert(err.message);
  }
});

// ---- Logout --------------------------------------------------------------

els.logoutBtn.addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  location.reload();
});

// ---- Copy ----------------------------------------------------------------

els.copyUrl.addEventListener('click', () => copyText(els.copyUrl, els.shareUrl.textContent));
els.copyToken.addEventListener('click', () => copyText(els.copyToken, els.shareToken.textContent));

async function copyText(button, text) {
  // navigator.clipboard only exists in secure contexts (HTTPS or localhost);
  // fall back to the legacy execCommand approach on plain-HTTP LAN addresses.
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  if (!ok) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    document.body.appendChild(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
  }
  if (ok && button) {
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  }
}

// ---- Detected models -----------------------------------------------------

async function refreshDetected() {
  try {
    const { detected, unslothManual } = await api('/api/models/detected', { method: 'POST' });
    const hosted = new Set();
    // Re-fetch hosted to keep toggles accurate.
    const hostedRes = await api('/api/host/models');
    for (const m of hostedRes.hostedModels || []) hosted.add(m.model);
    els.detectedNote.textContent = unslothManual ? '— unsloth not auto-detected, add a URL below' : '';
    renderModels(detected, hosted);
  } catch (err) {
    els.detectedNote.textContent = `error: ${err.message}`;
  }
}

function renderModels(detected, hosted) {
  els.modelsList.innerHTML = '';
  if (detected.length === 0) {
    els.modelsList.innerHTML = '<p class="muted">No local models detected. Is Ollama or Unsloth running?</p>';
    return;
  }
  for (const m of detected) {
    const row = document.createElement('div');
    row.className = 'model-row';
    const isHosted = hosted.has(m.model);
    row.innerHTML = `
      <div>
        <div class="name">${escapeHtml(m.model)}</div>
        <div class="meta">${escapeHtml(m.backend)} · ${escapeHtml(m.backendUrl)}</div>
      </div>
      <label class="switch">
        <input type="checkbox" ${isHosted ? 'checked' : ''} data-model="${escapeAttr(m.model)}" data-backend="${escapeAttr(m.backend)}" data-url="${escapeAttr(m.backendUrl)}" />
        <span class="slider"></span>
      </label>`;
    els.modelsList.appendChild(row);
  }
  els.modelsList.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', async (e) => {
      const { model, backend, url } = e.target.dataset;
      try {
        await api('/api/host/toggle', {
          method: 'POST',
          body: JSON.stringify({ model, backend, backendUrl: url, on: e.target.checked }),
        });
        refreshDetected();
      } catch (err) {
        alert(err.message);
        e.target.checked = !e.target.checked;
      }
    });
  });
}

// ---- Chat ----------------------------------------------------------------

async function populateChatModels(status) {
  // Prefer the router's pooled model list; fall back to locally detected ones.
  let models = [];
  try {
    const res = await fetch('/v1/models');
    if (res.ok) {
      const body = await res.json();
      models = (body.data || []).map((m) => m && m.id).filter(Boolean);
    }
  } catch {
    /* fall back below */
  }
  if (models.length === 0) {
    models = (status.detectedModels || []).map((m) => m && m.model).filter(Boolean);
  }
  models = [...new Set(models)];

  const previous = els.chatModel.value;
  els.chatModel.innerHTML = '';
  if (models.length === 0) {
    const opt = document.createElement('option');
    opt.textContent = 'no models';
    els.chatModel.appendChild(opt);
    return;
  }
  for (const model of models) {
    const opt = document.createElement('option');
    opt.value = model;
    opt.textContent = model;
    els.chatModel.appendChild(opt);
  }
  if (previous && models.includes(previous)) els.chatModel.value = previous;
}

els.chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const model = els.chatModel.value;
  const content = els.chatInput.value.trim();
  if (!model || !content) return;
  els.chatInput.value = '';
  appendChat('you', content);
  appendChat('assistant', '');
  try {
    await streamChat(model, content);
  } catch (err) {
    appendChat('assistant', `[error] ${err.message}`);
  }
});

async function streamChat(model, content) {
  const res = await fetch('/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content }] }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = typeof body.error === 'string' ? body.error : body.error && body.error.message;
    throw new Error(msg || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const line of parts) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]' || data === '') continue;
      let evt;
      try { evt = JSON.parse(data); } catch { continue; }
      if (evt.type === 'content_block_delta' && evt.delta && evt.delta.type === 'text_delta') {
        out += evt.delta.text || '';
        setLastAssistant(out);
      }
    }
  }
}

function appendChat(role, text) {
  const line = document.createElement('div');
  line.className = role;
  line.innerHTML = `<strong>${escapeHtml(role)}:</strong> ${escapeHtml(text)}`;
  els.chatOutput.appendChild(line);
  els.chatOutput.scrollTop = els.chatOutput.scrollHeight;
}

function setLastAssistant(text) {
  const children = els.chatOutput.children;
  const last = children[children.length - 1];
  if (last) last.innerHTML = `<strong>assistant:</strong> ${escapeHtml(text)}`;
  els.chatOutput.scrollTop = els.chatOutput.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

// Populate hosted list in the share panel.
function populateHosted(hostedModels) {
  // (hosted models are shown in the Local models panel after refresh)
}

// Poll connection status.
setInterval(async () => {
  try {
    const status = await api('/api/config/status');
    updateStatus(status);
    const onlyPlaceholder =
      els.chatModel.options.length === 1 &&
      els.chatModel.options[0].textContent === 'no models';
    if (els.chatModel.options.length === 0 || onlyPlaceholder) populateChatModels(status);
  } catch {
    /* ignore transient errors */
  }
}, 5000);

init();
