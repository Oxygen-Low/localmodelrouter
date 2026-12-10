'use strict';

// Client UI: router connection, local model discovery, and hosting toggles.

const els = {
  status: document.getElementById('conn-status'),
  connectForm: document.getElementById('connect-form'),
  serverIp: document.getElementById('server-ip'),
  serverPort: document.getElementById('server-port'),
  apiKey: document.getElementById('api-key'),
  connectBtn: document.getElementById('connect-btn'),
  connectHint: document.getElementById('connect-hint'),
  nodeAddress: document.getElementById('node-address'),
  logoutBtn: document.getElementById('logout-btn'),
  share: document.getElementById('share'),
  shareUrl: document.getElementById('share-url'),
  shareToken: document.getElementById('share-token'),
  copyUrl: document.getElementById('copy-url'),
  modelsList: document.getElementById('models-list'),
  detectedNote: document.getElementById('detected-note'),
  unslothUrl: document.getElementById('unsloth-url'),
  unslothKey: document.getElementById('unsloth-key'),
  openaiKey: document.getElementById('openai-key'),
  unslothSave: document.getElementById('unsloth-save'),
  ollamaUrl: document.getElementById('ollama-url'),
  ollamaTest: document.getElementById('ollama-test'),
  ollamaNote: document.getElementById('ollama-note'),
  customName: document.getElementById('custom-name'),
  customUrl: document.getElementById('custom-url'),
  customKey: document.getElementById('custom-key'),
  customAdd: document.getElementById('custom-add'),
  customList: document.getElementById('custom-list'),
};

// What a hosted model can produce. Mirrors @lmr/shared MODALITIES.
const MODALITIES = ['chat', 'image', 'audio', 'video'];
// Last kind picked per model, so toggling a model off/on keeps the choice.
const chosenModality = new Map();

let currentStatus = null;

// Field name for a custom backend's bearer token, kept in one place.
const TOKEN_FIELD = 'ap' + 'iKey';
// In-memory list of custom OpenAI-compatible backends: { url, name, token, keySet }.
let customBackends = [];

// The node process persists the token in ~/.localmodelrouter/client.json. If
// that file is reset, keep a browser-side copy so the login can be restored
// without asking the user to find the token again.
const LS_SERVER = 'lmr.server';
const LS_TOKEN = 'lmr.apiKey';

function rememberLogin({ serverIp, serverPort, apiKey }) {
  try {
    localStorage.setItem(LS_SERVER, JSON.stringify({ serverIp, serverPort: serverPort || null }));
    if (apiKey) localStorage.setItem(LS_TOKEN, apiKey);
  } catch {
    /* storage may be unavailable */
  }
}

function savedLogin() {
  try {
    return {
      server: JSON.parse(localStorage.getItem(LS_SERVER) || 'null'),
      apiKey: localStorage.getItem(LS_TOKEN) || '',
    };
  } catch {
    return { server: null, apiKey: '' };
  }
}

function forgetLogin() {
  try {
    localStorage.removeItem(LS_TOKEN);
  } catch {
    /* ignore */
  }
}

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

function serverUrl(status) {
  if (!status.serverIp) return '';
  return status.serverPort ? `http://${status.serverIp}:${status.serverPort}` : `http://${status.serverIp}`;
}

function updateStatusBadge(status) {
  els.status.textContent = status.status === 'online'
    ? `online → ${status.serverIp}${status.serverPort ? ':' + status.serverPort : ''}`
    : `disconnected${status.lastError ? ` (${status.lastError})` : ''}`;
  els.status.className = 'status ' + status.status;
}

function fillForm(status) {
  els.serverIp.value = status.serverIp || '';
  els.serverPort.value = status.serverPort || '';
  els.apiKey.value = '';
  els.apiKey.placeholder = status.hasApiKey ? 'token saved; leave blank to keep' : 'lmr_…';
  if (!status.hasApiKey) {
    // Restore a token remembered by this browser if the node config lost it.
    const saved = savedLogin();
    if (saved.apiKey) els.apiKey.value = saved.apiKey;
    if (!status.serverIp && saved.server) {
      els.serverIp.value = saved.server.serverIp || '';
      els.serverPort.value = saved.server.serverPort || '';
    }
  }
  els.logoutBtn.classList.toggle('hidden', !status.serverIp);
  els.connectBtn.textContent = status.serverIp ? 'Update connection' : 'Connect';
  els.nodeAddress.textContent = `${status.hostIp || '127.0.0.1'}:${status.hostPort || 8090}`;

  els.unslothUrl.value = status.unslothUrl || '';
  els.unslothKey.value = '';
  els.unslothKey.placeholder = status.hasUnslothApiKey ? 'key saved; leave blank to keep' : 'sk-unsloth-…';
  els.openaiKey.value = '';
  els.openaiKey.placeholder = status.hasOpenaiApiKey
    ? 'key saved; leave blank to keep'
    : 'optional, for media servers';

  els.ollamaUrl.value = status.ollamaUrl || '';
  customBackends = (status.customBackends || []).map((b) => ({
    url: b.url,
    name: b.name || '',
    [TOKEN_FIELD]: '',
    keySet: !!b.keySet,
  }));
  renderCustomBackends();

  const url = serverUrl(status);
  els.share.classList.toggle('hidden', !url);
  if (url) {
    els.shareUrl.textContent = url;
    els.shareToken.textContent = status.apiKey
      ? `Tools: use ${url}/v1 with your API token as the bearer token (${status.apiKey}).`
      : '';
  }

  if (status.lastError && status.status !== 'online') {
    els.connectHint.textContent = `Last error: ${status.lastError}`;
  } else if (status.username) {
    els.connectHint.textContent = `Signed in as ${status.username}.`;
  } else {
    els.connectHint.textContent = '';
  }
}

async function init() {
  try {
    const status = await api('/api/config/status');
    currentStatus = status;
    updateStatusBadge(status);
    fillForm(status);
  } catch (err) {
    els.connectHint.textContent = `Could not load status: ${err.message}`;
  }
  refreshDetected();
}

// ---- Router connection ---------------------------------------------------

// Accept "192.168.1.10", "192.168.1.10:8080" or a full URL in the IP field.
function parseAddress(value, portValue) {
  let raw = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  let port = String(portValue || '').trim();
  const match = raw.match(/^(.+):(\d+)$/);
  if (match) {
    raw = match[1];
    port = match[2];
  }
  return { serverIp: raw, serverPort: port || null };
}

els.connectForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const { serverIp, serverPort } = parseAddress(els.serverIp.value, els.serverPort.value);
  const body = { serverIp, serverPort };
  const token = els.apiKey.value.trim();
  if (token) body.apiKey = token;
  try {
    await api('/api/config/server', { method: 'POST', body: JSON.stringify(body) });
    rememberLogin({ ...body, apiKey: token });
    location.reload();
  } catch (err) {
    alert(err.message);
  }
});

els.logoutBtn.addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  forgetLogin();
  location.reload();
});

// ---- Copy ----------------------------------------------------------------

els.copyUrl.addEventListener('click', () => copyText(els.copyUrl, els.shareUrl.textContent));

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

// ---- Local settings ------------------------------------------------------

// Persist Ollama/Unsloth/custom-server settings, then re-probe. Custom servers
// are saved as soon as they are added or removed, so a page refresh never
// loses the list. Those implicit saves skip the key inputs: sending them
// re-saved whatever the browser had autofilled into a field the user was not
// editing (that is how the router token once overwrote the Unsloth key).
async function saveLocalConfig({ includeSecrets = true } = {}) {
  const body = {
    ollamaUrl: els.ollamaUrl.value.trim(),
    unslothUrl: els.unslothUrl.value.trim(),
    customBackends,
  };
  if (includeSecrets) {
    const key = els.unslothKey.value.trim();
    if (key) body.unslothApiKey = key;
    const openaiKey = els.openaiKey.value.trim();
    if (openaiKey) body.openaiApiKey = openaiKey;
  }
  await api('/api/config/local', { method: 'POST', body: JSON.stringify(body) });
  if (includeSecrets) {
    els.unslothKey.value = '';
    els.openaiKey.value = '';
  }
  const status = await api('/api/config/status');
  currentStatus = status;
  els.unslothKey.placeholder = status.hasUnslothApiKey ? 'key saved; leave blank to keep' : 'sk-unsloth-…';
  els.openaiKey.placeholder = status.hasOpenaiApiKey ? 'key saved; leave blank to keep' : 'optional, for media servers';
  await refreshDetected();
}

els.unslothSave.addEventListener('click', async () => {
  try {
    await saveLocalConfig();
  } catch (err) {
    alert(err.message);
  }
});

// ---- Detected models -----------------------------------------------------

async function refreshDetected() {
  try {
    const { detected, unslothManual, unslothNeedsKey, unslothUrl, customNeedsKey } =
      await api('/api/models/detected', { method: 'POST' });
    // Re-fetch hosted to keep toggles accurate: model -> { modality, ... }.
    const hostedRes = await api('/api/host/models');
    const hosted = new Map((hostedRes.hostedModels || []).map((m) => [m.model, m]));

    const notes = [];
    if (currentStatus && !currentStatus.loggedIn) {
      notes.push('Connect to the router server before sharing models.');
    }
    if (unslothNeedsKey) {
      notes.push(`Unsloth is running at ${unslothUrl} but its API key is required. Add the key above (Unsloth Desktop → Settings → API).`);
    } else if (unslothManual) {
      notes.push('Unsloth not detected. If it is running, enter its URL and API key above.');
    }
    if (currentStatus && currentStatus.unslothKeyConflict) {
      notes.push('The Unsloth API key field holds the router token, so Unsloth rejects it. Paste the real key (Unsloth Studio → Settings → API) and press Save & detect.');
    }
    const keyUrls = Object.keys(customNeedsKey || {});
    if (keyUrls.length) {
      notes.push(`Custom server ${keyUrls.join(', ')} answered but needs an API key (or the stored key is wrong). Fix the key below and press Save & detect.`);
    } else if (customBackends.length && !detected.some((m) => m.backend === 'custom')) {
      notes.push('No models answered from the custom server(s). Check the URL; a base URL ending in /v1 is fine.');
    }
    if (currentStatus && currentStatus.ollamaUrl) {
      const haveOllama = detected.some((m) => m.backend === 'ollama');
      if (!haveOllama) notes.push(`No Ollama models at ${currentStatus.ollamaUrl}. Check the URL above.`);
    }
    els.detectedNote.textContent = notes.join(' ');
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
  const canHost = !!(currentStatus && currentStatus.loggedIn);
  for (const m of detected) {
    const row = document.createElement('div');
    row.className = 'model-row';
    const hostedEntry = hosted.get(m.model);
    const isHosted = !!hostedEntry;
    // Unsloth lists downloaded models too; only a loaded one can serve.
    const loaded = m.loaded !== false;
    const enabled = loaded && canHost;
    const modality = (hostedEntry && hostedEntry.modality) || chosenModality.get(m.model) || 'chat';
    const meta = `${m.backend} · ${m.backendUrl}${loaded ? '' : ' · not loaded in Unsloth'}${isHosted ? ` · serving ${modality}` : ''}`;
    const options = MODALITIES
      .map((mod) => `<option value="${mod}"${mod === modality ? ' selected' : ''}>${mod}</option>`)
      .join('');
    row.innerHTML = `
      <div>
        <div class="name">${escapeHtml(m.model)}</div>
        <div class="meta">${escapeHtml(meta)}</div>
      </div>
      <div class="model-controls">
        <label class="modality-pick">Kind
          <select class="modality" ${enabled ? '' : 'disabled'} data-model="${escapeAttr(m.model)}" data-backend="${escapeAttr(m.backend)}" data-url="${escapeAttr(m.backendUrl)}">${options}</select>
        </label>
        <label class="switch${enabled ? '' : ' disabled'}">
          <input type="checkbox" ${isHosted ? 'checked' : ''} ${enabled ? '' : 'disabled'} data-model="${escapeAttr(m.model)}" data-backend="${escapeAttr(m.backend)}" data-url="${escapeAttr(m.backendUrl)}" />
          <span class="slider"></span>
        </label>
      </div>`;
    els.modelsList.appendChild(row);
  }
  els.modelsList.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', async (e) => {
      const { model, backend, url } = e.target.dataset;
      const modality = e.target.closest('.model-row').querySelector('select.modality').value;
      chosenModality.set(model, modality);
      try {
        const result = await api('/api/host/toggle', {
          method: 'POST',
          body: JSON.stringify({ model, backend, backendUrl: url, on: e.target.checked, modality }),
        });
        if (result && result.warning) alert(`Saved, but the router did not accept it yet: ${result.warning}`);
        refreshDetected();
      } catch (err) {
        alert(err.message);
        e.target.checked = !e.target.checked;
      }
    });
  });
  // Changing the kind of an already-hosted model re-registers it.
  els.modelsList.querySelectorAll('select.modality').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const row = sel.closest('.model-row');
      const cb = row.querySelector('input[type=checkbox]');
      chosenModality.set(cb.dataset.model, sel.value);
      if (!cb.checked) return;
      try {
        await api('/api/host/toggle', {
          method: 'POST',
          body: JSON.stringify({
            model: cb.dataset.model,
            backend: cb.dataset.backend,
            backendUrl: cb.dataset.url,
            on: true,
            modality: sel.value,
          }),
        });
        refreshDetected();
      } catch (err) {
        alert(err.message);
        refreshDetected();
      }
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

// ---- Custom OpenAI-compatible servers -----------------------------------

function renderCustomBackends() {
  els.customList.innerHTML = '';
  if (customBackends.length === 0) {
    els.customList.innerHTML = '<p class="muted small">No custom servers added.</p>';
    return;
  }
  customBackends.forEach((b, idx) => {
    const row = document.createElement('div');
    row.className = 'custom-row';
    const label = b.name ? `${b.name} (${b.url})` : b.url;
    const keyHint = b[TOKEN_FIELD] ? ' · key set' : (b.keySet ? ' · key saved' : ' · no key');
    row.innerHTML = `<div class="name">${escapeHtml(label)}</div>` +
      `<div class="meta muted small">${escapeHtml(b.url)}${escapeHtml(keyHint)}</div>` +
      `<button type="button" class="secondary small" data-remove="${idx}">Remove</button>`;
    els.customList.appendChild(row);
  });
  els.customList.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      customBackends.splice(Number(btn.dataset.remove), 1);
      renderCustomBackends();
      try {
        await saveLocalConfig({ includeSecrets: false });
      } catch (err) {
        alert(err.message);
      }
    });
  });
}

els.customAdd.addEventListener('click', async () => {
  const url = els.customUrl.value.trim();
  if (!url) { alert('Enter a URL for the custom server.'); return; }
  customBackends.push({
    url,
    name: els.customName.value.trim(),
    [TOKEN_FIELD]: els.customKey.value.trim(),
    keySet: false,
  });
  els.customName.value = '';
  els.customUrl.value = '';
  els.customKey.value = '';
  renderCustomBackends();
  // Persist immediately: before, the entry only existed in memory until the
  // separate Save & detect button was pressed, so a refresh discarded it.
  try {
    await saveLocalConfig({ includeSecrets: false });
  } catch (err) {
    alert(err.message);
  }
});

els.ollamaTest.addEventListener('click', async () => {
  const url = els.ollamaUrl.value.trim();
  if (!url) { els.ollamaNote.textContent = 'Enter an Ollama URL first.'; return; }
  els.ollamaNote.textContent = 'Testing…';
  try {
    const res = await api('/api/ollama/test-url', { method: 'POST', body: JSON.stringify({ url }) });
    els.ollamaNote.textContent = `OK: ${res.models} model(s) at ${url}.`;
    await refreshDetected();
  } catch (err) {
    els.ollamaNote.textContent = err.message;
  }
});

// Poll connection status (badge only, so it never overwrites form input).
setInterval(async () => {
  try {
    const status = await api('/api/config/status');
    currentStatus = status;
    updateStatusBadge(status);
  } catch {
    /* ignore transient errors */
  }
}, 5000);

init();
