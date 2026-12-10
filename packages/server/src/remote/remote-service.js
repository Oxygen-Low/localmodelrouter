'use strict';

const http = require('http');
const { createRemoteApp } = require('./remote-app');
const { createTunnelManager } = require('./tunnel');
const { createRemoteState } = require('./state');

/**
 * Owns everything Remote Access needs: the loopback-only listener in front of
 * the tunnel, the cloudflared process, and the persisted on/off switch.
 *
 * The listener binds 127.0.0.1 explicitly so the tunnel is the only path in.
 * `status()` is what the dashboard renders: enabled, listener port, tunnel
 * state, public URL, and the last tunnel error.
 *
 * URL stability across restarts and auto-updates:
 *   - named tunnel (`CLOUDFLARE_TUNNEL_TOKEN` + `REMOTE_PUBLIC_URL`): the
 *     hostname is fixed in Cloudflare, so it is identical after every restart.
 *   - quick tunnel: Cloudflare assigns a fresh trycloudflare.com hostname on
 *     each run. The last one is persisted and reported as `previousUrl` with
 *     `urlChanged: true`, so the dashboard can tell the operator to update their
 *     client instead of silently handing them a dead URL.
 */
function createRemoteService({
  store,
  registry,
  dataDir,
  remotePort,
  cloudflaredPath = 'cloudflared',
  tunnelToken = '',
  publicUrl = '',
  proxyTimeoutMs,
  mediaTimeoutMs,
  appFactory = createRemoteApp,
  tunnelFactory = createTunnelManager,
  spawnImpl,
  listenPort,
  log = console.log,
}) {
  const state = createRemoteState(dataDir);
  const app = appFactory({ store, registry, proxyTimeoutMs, mediaTimeoutMs });
  const port = Number.isInteger(listenPort) ? listenPort : remotePort;

  let server = null;
  let boundPort = null;
  let tunnel = null;

  function listen() {
    return new Promise((resolve, reject) => {
      if (server) return resolve(server);
      const s = http.createServer(app);
      const onError = (err) => reject(err);
      s.once('error', onError);
      s.listen(port, '127.0.0.1', () => {
        s.removeListener('error', onError);
        s.on('error', (err) => log(`[remote] listener error: ${err.message}`));
        server = s;
        boundPort = s.address().port;
        log(`[remote] listener on 127.0.0.1:${boundPort}`);
        resolve(s);
      });
    });
  }

  function stopListener() {
    if (!server) return Promise.resolve();
    const s = server;
    server = null;
    boundPort = null;
    return new Promise((resolve) => {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      s.close(() => resolve());
    });
  }

  async function enable() {
    state.set({ enabled: true, ...(tunnelToken && publicUrl ? { publicUrl } : {}) });
    await listen();
    if (!tunnel) {
      tunnel = tunnelFactory({
        cloudflaredPath,
        targetUrl: `http://127.0.0.1:${boundPort}`,
        token: tunnelToken,
        publicUrl,
        log,
        // Persist whatever hostname the tunnel reports. For a quick tunnel a new
        // hostname means the old one is dead: keep it as previousUrl so the
        // dashboard can flag the change.
        onUrl: (found) => {
          if (tunnelToken) {
            state.set({ publicUrl: found });
            return;
          }
          const saved = state.get();
          if (saved.quickUrl && saved.quickUrl !== found) {
            log(`[remote] quick tunnel URL changed: ${saved.quickUrl} -> ${found}`);
            state.set({ quickUrl: found, previousUrl: saved.quickUrl });
          } else {
            state.set({ quickUrl: found });
          }
        },
        ...(spawnImpl ? { spawnImpl } : {}),
      });
    }
    tunnel.start();
    return status();
  }

  async function disable() {
    if (tunnel) {
      tunnel.stop();
      tunnel = null;
    }
    await stopListener();
    state.set({ enabled: false, previousUrl: '' });
    return status();
  }

  /** Resume the saved setting at process start; safe to call when disabled. */
  async function resume() {
    if (!state.get().enabled) return status();
    try {
      return await enable();
    } catch (err) {
      log(`[remote] failed to resume remote access: ${err.message}`);
      state.set({ enabled: false });
      return status();
    }
  }

  async function shutdown() {
    if (tunnel) {
      tunnel.stop();
      tunnel = null;
    }
    await stopListener();
  }

  function status() {
    const saved = state.get();
    const t = tunnel ? tunnel.status() : null;
    const tokenMode = !!(t && t.tokenMode) || !!tunnelToken;
    const url = (t && t.url) || (tokenMode ? saved.publicUrl : '');
    const previousUrl = !tokenMode ? saved.previousUrl : '';
    return {
      enabled: saved.enabled,
      status: saved.enabled ? (t ? t.status : 'starting') : 'stopped',
      url,
      previousUrl,
      urlChanged: !!(previousUrl && url),
      stable: tokenMode && !!saved.publicUrl,
      error: (t && t.error) || '',
      targetUrl: t ? t.targetUrl : '',
      port: boundPort,
      cloudflaredPath,
      tokenMode,
    };
  }

  return { enable, disable, resume, shutdown, status };
}

module.exports = { createRemoteService };
