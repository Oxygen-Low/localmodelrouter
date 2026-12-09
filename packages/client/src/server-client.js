'use strict';

const { BEARER_PREFIX } = require('@lmr/shared');

/**
 * Thin HTTP client for talking to the router server. All long-lived server
 * interaction (login, register, heartbeat, model listing, request forwarding)
 * goes through here. The server token is injected as a Bearer header.
 */
class ServerClient {
  /**
   * @param {(path: string, init: object) => Promise<any>} fetcher
   *   injected so tests can stub HTTP; defaults to global fetch
   */
  constructor(getConfig, fetcher = fetch) {
    this.getConfig = getConfig;
    this.fetcher = fetcher;
    this.status = 'disconnected'; // disconnected | connecting | online
    this.lastError = null;
  }

  get baseUrl() {
    const cfg = this.getConfig();
    const port = cfg.serverPort ? `:${cfg.serverPort}` : '';
    return `http://${cfg.serverIp}${port}`;
  }

  async checkReachable() {
    const cfg = this.getConfig();
    if (!cfg.serverIp) {
      this.status = 'disconnected';
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await this.fetcher(`${this.baseUrl}/api/health`, { signal: controller.signal });
      this.status = res.ok ? 'online' : 'disconnected';
      return res.ok;
    } catch (err) {
      this.status = 'disconnected';
      this.lastError = err.message;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async login(username, token) {
    const res = await this.fetcher(`${this.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, token }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body.error && body.error.message) || `login failed (${res.status})`);
    return body;
  }

  async listModels() {
    const res = await this.fetcher(`${this.baseUrl}/v1/models`, {
      headers: { 'Content-Type': 'application/json', Authorization: `${BEARER_PREFIX}${this.getConfig().apiKey}` },
    });
    if (!res.ok) throw new Error(`models failed (${res.status})`);
    return res.json();
  }

  async listHosts() {
    // Hosts listing requires a session cookie, which the server mints on login.
    // We mirror it back on each request by re-reading the login cookie jar.
    const res = await this.fetcher(`${this.baseUrl}/api/hosts`, {
      headers: { 'Content-Type': 'application/json', Authorization: `${BEARER_PREFIX}${this.getConfig().apiKey}` },
    });
    if (!res.ok) throw new Error(`hosts failed (${res.status})`);
    return res.json();
  }

  async register({ host, port, models }) {
    const res = await this.fetcher(`${this.baseUrl}/api/hosts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${BEARER_PREFIX}${this.getConfig().apiKey}`,
      },
      body: JSON.stringify({ host, port, models, nodeId: this.getConfig().nodeId || this.getConfig().username }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body.error && body.error.message) || `register failed (${res.status})`);
    return body;
  }

  async heartbeat(models) {
    const cfg = this.getConfig();
    const res = await this.fetcher(`${this.baseUrl}/api/hosts/${cfg.nodeId || cfg.username}/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${BEARER_PREFIX}${cfg.apiKey}`,
      },
      body: JSON.stringify({ models }),
    });
    if (!res.ok) throw new Error(`heartbeat failed (${res.status})`);
    return res.json();
  }

  /**
   * Forward a request to the server and return the raw Response (already
   * streamed). The consumer mounts this onto the client's own response.
   */
  async forward(path, body, signal) {
    const res = await this.fetcher(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${BEARER_PREFIX}${this.getConfig().apiKey}`,
      },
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
