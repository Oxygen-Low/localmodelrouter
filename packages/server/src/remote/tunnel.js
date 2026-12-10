'use strict';

const { spawn } = require('child_process');

// Quick tunnels print their hostname on stderr, e.g.
//   INF |  https://plain-fox-tries-carefully.trycloudflare.com  |
const QUICK_TUNNEL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** First trycloudflare.com URL in a chunk of cloudflared output, or null. */
function parseTunnelUrl(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(QUICK_TUNNEL_RE);
  return match ? match[0] : null;
}

/**
 * Owns one cloudflared child process.
 *
 * Quick mode runs `cloudflared tunnel --url <target>` and reads the public
 * hostname off stderr. A quick tunnel's hostname is assigned by Cloudflare per
 * run, so it cannot be reused across restarts.
 *
 * Token mode runs `cloudflared tunnel run --token <t>` for a named tunnel whose
 * hostname is configured in the Cloudflare dashboard. That hostname is stable
 * across restarts and updates, so `publicUrl` is reported as soon as the
 * process starts.
 *
 * If the process exits while the user still wants remote access, it is
 * restarted with a short delay, at most `maxRestarts` times.
 */
function createTunnelManager({
  cloudflaredPath = 'cloudflared',
  targetUrl,
  token = '',
  publicUrl = '',
  log = () => {},
  onUrl = () => {},
  spawnImpl = spawn,
  restartDelayMs = 5000,
  maxRestarts = 5,
} = {}) {
  let child = null;
  let url = '';
  let status = 'stopped'; // stopped | starting | running | failed
  let lastError = '';
  let restarts = 0;
  let restartTimer = null;
  let stopping = false;

  function args() {
    if (token) return ['tunnel', 'run', '--token', token];
    return ['tunnel', '--url', targetUrl, '--no-autoupdate'];
  }

  function noteUrl(line) {
    const found = parseTunnelUrl(line);
    if (!found || found === url) return;
    url = found;
    status = 'running';
    restarts = 0;
    lastError = '';
    log(`[remote] tunnel ready at ${url}`);
    onUrl(url);
  }

  function start() {
    if (child) return status;
    stopping = false;
    status = 'starting';
    lastError = '';
    // A named tunnel keeps the hostname configured in Cloudflare, so it is
    // known up front. Quick tunnels only reveal theirs once connected.
    if (token) {
      url = publicUrl || '';
      if (url) {
        status = 'running';
        log(`[remote] named tunnel started for ${url}`);
      }
    }
    const proc = spawnImpl(cloudflaredPath, args(), {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;

    const feed = (buf) => {
      for (const line of String(buf).split('\n')) noteUrl(line);
    };
    if (proc.stdout) proc.stdout.on('data', feed);
    if (proc.stderr) proc.stderr.on('data', feed);

    proc.on('error', (err) => {
      if (child !== proc) return;
      child = null;
      status = 'failed';
      lastError =
        err && err.code === 'ENOENT'
          ? `cloudflared not found (looked for "${cloudflaredPath}"); install it or set CLOUDFLARED_PATH`
          : (err && err.message) || 'cloudflared failed to start';
      log(`[remote] ${lastError}`);
    });

    proc.on('exit', (code) => {
      if (child !== proc) return;
      child = null;
      if (stopping) {
        status = 'stopped';
        return;
      }
      if (restarts >= maxRestarts) {
        status = 'failed';
        lastError = `cloudflared exited (code ${code}) ${maxRestarts} times; giving up`;
        log(`[remote] ${lastError}`);
        return;
      }
      restarts += 1;
      status = 'starting';
      lastError = `cloudflared exited (code ${code}); restarting (${restarts}/${maxRestarts})`;
      log(`[remote] ${lastError}`);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        start();
      }, restartDelayMs);
      if (typeof restartTimer.unref === 'function') restartTimer.unref();
    });

    return status;
  }

  function stop() {
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    const proc = child;
    child = null;
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }
    status = 'stopped';
  }

  function currentStatus() {
    return { status, url, error: lastError, targetUrl, tokenMode: !!token };
  }

  return { start, stop, status: currentStatus };
}

module.exports = { parseTunnelUrl, createTunnelManager };
