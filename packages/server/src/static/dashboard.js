'use strict';

// Server dashboard: login, pooled models + hosts, and usage ("who used what").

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
