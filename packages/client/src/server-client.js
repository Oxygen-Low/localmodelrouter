'use strict';

const { BEARER_PREFIX, DEFAULT_SERVER_PORT, REACHABILITY_TIMEOUT_MS } = require('@lmr/shared');

/**
 * Thin HTTP client for talking to the router server. All long-lived server
 * interaction (login, register, heartbeat, model listing, request forwarding)
 * goes through here. The server token is injected as a Bearer header.
 */
class ServerClient {
  /**
   * @param {() => object} getConfig
   * @param {(path: string, init: object) => Promise<any>} fetcher
   *   injected so tests can stub HTTP; defaults to global fetch
   */
  constructor(getConfig, fetcher = fetch) {
    this.getConfig = getConfig;
    this.fetcher = fetcher;
    this.status = 'disconnected'; // disconnected | connecting | online
    this.lastError = null;
  }

  _baseUrl(cfg) {
    const port = cfg.serverPort ? `:${cfg.serverPort}` : `:${DEFAULT_SERVER_PORT}`;
    return `http://${cfg.serverIp}${port}`;
  }

  get baseUrl() {
    return this._baseUrl(this.getConfig());
  }

  _bearer(cfg) {
    return { 'Content-Type': 'application/json', Authorization: `${BEARER_PREFIX}${cfg.apiKey}` };
  }

  async checkReachable() {
    const cfg = this.getConfig();
    if (!cfg.serverIp) {
      this.status = 'disconnected';
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REACHABILITY_TIMEOUT_MS);
    try {
      const res = await this.fetcher(`${this._baseUrl(cfg)}/api/health`, { signal: controller.signal });
      this.status = res.ok ? 'online' : 'disconnected';
      if (res.ok) this.lastError = null;
      return res.ok;
    } catch (err) {
      this.status = 'disconnected';
      this.lastError = err.message;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async login(username, token, overrides) {
    const cfg = { ...this.getConfig(), ...(overrides || {}) };
    const res = await this.fetcher(`${this._baseUrl(cfg)}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, token }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body.error && body.error.message) || `login failed (${res.status})`);
    this.status = 'online';
    this.lastError = null;
    return body;
  }

  async listModels() {
    const cfg = this.getConfig();
    const res = await this.fetcher(`${this._baseUrl(cfg)}/v1/models`, {
      headers: this._bearer(cfg),
    });
    if (!res.ok) throw new Error(`models failed (${res.status})`);
    return res.json();
  }

  async listHosts() {
    const cfg = this.getConfig();
    const res = await this.fetcher(`${this._baseUrl(cfg)}/api/hosts`, {
      headers: this._bearer(cfg),
    });
    if (!res.ok) throw new Error(`hosts failed (${res.status})`);
    return res.json();
  }

  async register({ host, port, models }) {
    const cfg = this.getConfig();
    const res = await this.fetcher(`${this._baseUrl(cfg)}/api/hosts`, {
      method: 'POST',
      headers: this._bearer(cfg),
      body: JSON.stringify({ host, port, models, nodeId: cfg.nodeId || cfg.username }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error((body.error && body.error.message) || `register failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    this.status = 'online';
    this.lastError = null;
    return body;
  }

  async heartbeat(models) {
    const cfg = this.getConfig();
    const id = encodeURIComponent(cfg.nodeId || cfg.username || '');
    const res = await this.fetcher(`${this._baseUrl(cfg)}/api/hosts/${id}/heartbeat`, {
      method: 'POST',
      headers: this._bearer(cfg),
      body: JSON.stringify({ models }),
    });
    if (!res.ok) {
      const err = new Error(`heartbeat failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    this.status = 'online';
    this.lastError = null;
    return res.json();
  }

  async deregister() {
    const cfg = this.getConfig();
    if (!cfg.apiKey) return;
    const id = encodeURIComponent(cfg.nodeId || cfg.username || '');
    if (!id) return;
    const res = await this.fetcher(`${this._baseUrl(cfg)}/api/hosts/${id}/deregister`, {
      method: 'POST',
      headers: this._bearer(cfg),
    });
    if (!res.ok) {
      const err = new Error(`deregister failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.json().catch(() => ({}));
  }

  /**
   * Forward a request to the server and return the raw Response (already
   * streamed). The consumer mounts this onto the client's own response.
   */
  async forward(path, body, signal) {
    const cfg = this.getConfig();
    const res = await this.fetcher(`${this._baseUrl(cfg)}${path}`, {
      method: 'POST',
      headers: this._bearer(cfg),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      let errMsg = `upstream ${res.status}`;
      if (parsed && parsed.error) {
        errMsg =
          typeof parsed.error === 'string'
            ? parsed.error
            : parsed.error.message || parsed.error.type || errMsg;
      }
      const err = new Error(errMsg);
      err.status = res.status;
      err.body = parsed || text;
      throw err;
    }
    return res;
  }
}

module.exports = { ServerClient };
