# Plan: Remote Access via Cloudflare Tunnel

## Goal

Add a "Remote Access" setting to the server config page that starts a Cloudflare
tunnel to a dedicated, remote-key-only listener, so pooled models can be reached
from outside the LAN while per-user model allow-lists are enforced and no remote
traffic is written to the request log.

## Current context / assumptions

Repo: Node.js npm workspaces monorepo (`packages/shared`, `packages/server`,
`packages/client`, tests in `test/`).

Relevant existing code (read these before starting):

- `packages/server/src/config.js` builds config from env vars, data dir is
  `~/.localmodelrouter/data` (or `LMR_DATA_DIR`).
- `packages/server/src/index.js` wires store, registry, usage logger, proxy,
  middleware, app, then `app.listen(config.port, config.hostBind)`.
- `packages/server/src/app.js` defines all `/api/*` and `/v1/*` routes. Auth
  middleware is passed in. The dashboard is static files in
  `packages/server/src/static/`.
- `packages/server/src/auth/middleware.js` has `requireBearer` (API token),
  `requireSession` (signed cookie), `requireAuth` (either).
- `packages/server/src/datastore/store-json.js` is the JSON-file DataStore:
  users live in `users.json`, token lookup is a hash index (`tokenIndex`).
- `packages/server/src/proxy/proxy.js` and `packages/server/src/proxy/media.js`
  do routing plus usage logging via `usageLogger.begin()/log()/end()`.
- `packages/server/src/usage/logger.js` is the only writer of usage records;
  `store.logUsage()` also folds lifetime per-user totals.
- The Server Config dashboard tab is currently an empty black placeholder
  (`<div class="config-blank"></div>` in `static/index.html`, styled in
  `static/dashboard.css`).
- Tests: `test/unit.js` builds stores in temp dirs via `tmpDir`/`rmrf` and
  starts throwaway `http.createServer` upstreams. `npm test` runs
  `node test/unit.js && node test/media.js`.

Assumptions (state them in the PR description; ask the user only if one is wrong):

1. "Client website" means the server dashboard served at `http://<server>/`
   (the only web UI in the repo). Per-user remote model selection lives there.
2. `cloudflared` is installed by the operator. It is present on this machine at
   `/c/Users/info/.unsloth/studio/bin/cloudflared` (version 2026.12.0). The
   default config value is the bare command `cloudflared` on `PATH`.
3. Quick tunnels (`cloudflared tunnel --url ...`) are the default because they
   need no Cloudflare account. A named tunnel token
   (`CLOUDFLARE_TUNNEL_TOKEN`) is supported as an optional override.
4. Remote access is opt-in per user: no user can call models remotely until
   they generate a remote key and tick at least one model.
5. Remote requests are intentionally excluded from usage records AND from
   lifetime per-user totals (see Open questions).
6. There are no admin roles in this app. Every signed-in account can see the
   config tab, same as it can already see the Users tab.

## Architecture / proposed approach

The tunnel points at a second, loopback-only Express app (`127.0.0.1:REMOTE_PORT`)
that mounts only the model endpoints and authenticates with a per-user remote key
(never the dashboard session cookie, never the LAN API token). That remote proxy
is constructed with a `NullUsageLogger` and a per-user model gate, so allow-listed
models are the only ones routable and nothing about the request reaches the usage
log or totals. The dashboard's Server Config tab drives a small `RemoteService`
that owns the listener, spawns `cloudflared`, and parses the public URL from its
output.

## Files touched

New:

- `packages/server/src/remote/access.js`
- `packages/server/src/remote/state.js`
- `packages/server/src/remote/tunnel.js`
- `packages/server/src/remote/remote-app.js`
- `packages/server/src/remote/remote-service.js`

Modified:

- `packages/server/src/datastore/store-json.js`
- `packages/server/src/usage/logger.js`
- `packages/server/src/auth/middleware.js`
- `packages/server/src/proxy/proxy.js`
- `packages/server/src/proxy/media.js`
- `packages/server/src/config.js`
- `packages/server/src/app.js`
- `packages/server/src/index.js`
- `packages/server/src/static/index.html`
- `packages/server/src/static/dashboard.js`
- `packages/server/src/static/dashboard.css`
- `test/unit.js`
- `README.md`

---

## Task 0: Baseline

```bash
cd C:/localmodelrouter
npm test
```

Expected: `N passed, 0 failed` twice (unit then media), exit code 0. If this
fails, stop and report it. Do not build on a red baseline.

---

## Task 1: Store remote keys and per-user model lists (TDD)

### 1a. Write the failing tests

Append to `test/unit.js`, immediately before the final
`console.log(\`\\n${passed} passed, ${failed} failed\`);` line:

```js
  console.log('Remote access store');
  await test('mints a per-user remote key that is separate from the LAN token', () => {
    const dir = tmpDir('lmr-remote-key-');
    try {
      const store = createDataStore(dir);
      const created = store.createUser({ username: 'alice' });
      const minted = store.mintRemoteKey('alice');
      assert.ok(minted.token.startsWith('lmr_remote_'));
      assert.strictEqual(store.getUserByRemoteKey(minted.token).username, 'alice');
      // The LAN token must not authenticate remote access.
      assert.strictEqual(store.getUserByRemoteKey(created.token), null);
      // Garbage and empty presentations never resolve.
      assert.strictEqual(store.getUserByRemoteKey('nope'), null);
      assert.strictEqual(store.getUserByRemoteKey(''), null);
    } finally {
      rmrf(dir);
    }
  });

  await test('remote keys and model lists survive a reload', () => {
    const dir = tmpDir('lmr-remote-persist-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'bob' });
      const minted = store.mintRemoteKey('bob');
      store.setRemoteModels('bob', ['llama3', 'qwen2.5']);
      const reopened = createDataStore(dir);
      assert.strictEqual(reopened.getUserByRemoteKey(minted.token).username, 'bob');
      assert.deepStrictEqual(reopened.getRemoteModels('bob'), ['llama3', 'qwen2.5']);
    } finally {
      rmrf(dir);
    }
  });

  await test('revoking a remote key stops authentication and keeps models', () => {
    const dir = tmpDir('lmr-remote-revoke-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'carol' });
      const minted = store.mintRemoteKey('carol');
      store.setRemoteModels('carol', ['m1']);
      store.revokeRemoteKey('carol');
      assert.strictEqual(store.getUserByRemoteKey(minted.token), null);
      assert.deepStrictEqual(store.getRemoteModels('carol'), ['m1']);
      // Minting again rotates to a working key.
      const again = store.mintRemoteKey('carol');
      assert.strictEqual(store.getUserByRemoteKey(again.token).username, 'carol');
    } finally {
      rmrf(dir);
    }
  });
```

Run it:

```bash
node test/unit.js
```

Expected: 3 failures, first one reading
`TypeError: store.mintRemoteKey is not a function`, and the run ends
`... failed` with exit code 1.

### 1b. Implement in `packages/server/src/datastore/store-json.js`

In the constructor, next to `this.tokenIndex = new Map();` add:

```js
    this.remoteTokenIndex = new Map(); // remoteKeyHash -> username
```

In `_load()`, replace:

```js
    for (const user of Object.values(this.users)) {
      if (user.tokenHash) this.tokenIndex.set(user.tokenHash, user.username);
    }
```

with:

```js
    this.remoteTokenIndex = new Map();
    for (const user of Object.values(this.users)) {
      if (user.tokenHash) this.tokenIndex.set(user.tokenHash, user.username);
      if (user.remoteKeyHash) this.remoteTokenIndex.set(user.remoteKeyHash, user.username);
    }
```

After `resetToken(username) { ... }` add:

```js
  // ---- remote access keys ------------------------------------------------

  /**
   * Mint a fresh remote-access key for a user. Remote keys are deliberately
   * separate from the LAN API token: they are the only credential accepted
   * through the Cloudflare tunnel, so revoking one never locks the user out of
   * their LAN tooling (and a leaked LAN token never opens the tunnel).
   */
  mintRemoteKey(username) {
    const user = this.users[username];
    if (!user) return null;
    const token = `lmr_remote_${crypto.randomBytes(24).toString('base64url')}`;
    if (user.remoteKeyHash) this.remoteTokenIndex.delete(user.remoteKeyHash);
    user.remoteKeyHash = this._hashToken(token);
    this.remoteTokenIndex.set(user.remoteKeyHash, username);
    this._persist();
    return { username, token };
  }

  revokeRemoteKey(username) {
    const user = this.users[username];
    if (!user) return false;
    if (user.remoteKeyHash) this.remoteTokenIndex.delete(user.remoteKeyHash);
    delete user.remoteKeyHash;
    this._persist();
    return true;
  }

  getUserByRemoteKey(token) {
    if (!token) return null;
    const username = this.remoteTokenIndex.get(this._hashToken(token));
    return username ? this.users[username] : null;
  }

  /** Model ids this user has allowed for remote access. */
  getRemoteModels(username) {
    const user = this.users[username];
    if (!user || !Array.isArray(user.remoteModels)) return [];
    return user.remoteModels.slice();
  }

  setRemoteModels(username, models) {
    const user = this.users[username];
    if (!user) return null;
    user.remoteModels = Array.isArray(models) ? models.slice() : [];
    this._persist();
    return user.remoteModels.slice();
  }
```

In `listUsers()`, add one field to the returned object so the dashboard can
show key state:

```js
          hasRemoteKey: !!user.remoteKeyHash,
```

Run:

```bash
node test/unit.js
```

Expected: the three `Remote access store` tests print `✓`, totals end
`... passed, 0 failed`.

Commit:

```bash
git add test/unit.js packages/server/src/datastore/store-json.js
git commit -m "store: per-user remote access keys and model allow-lists"
```

---

## Task 2: Null usage logger (TDD)

### 2a. Failing test

Append after the tests from Task 1:

```js
  console.log('Null usage logger');
  await test('NullUsageLogger accepts the full logger API and records nothing', () => {
    const { NullUsageLogger } = require('../packages/server/src/usage/logger');
    const logger = new NullUsageLogger();
    const id = logger.begin({ username: 'x', model: 'm', host: 'h', format: 'openai' });
    assert.strictEqual(id, null);
    logger.end(id);
    assert.strictEqual(logger.log({ username: 'x', model: 'm' }), null);
    assert.deepStrictEqual(logger.list(), []);
    assert.deepStrictEqual(logger.listActive(), []);
  });
```

```bash
node test/unit.js
```

Expected: failure `TypeError: NullUsageLogger is not a constructor`.

### 2b. Implement in `packages/server/src/usage/logger.js`

Before `module.exports`, add:

```js
/**
 * Drop-in stand-in for UsageLogger used by the remote (tunnel) proxy. Remote
 * traffic must never appear in the "who used what" log, in the active-request
 * list, or in lifetime per-user totals, so every method is a no-op.
 */
class NullUsageLogger {
  begin() {
    return null;
  }

  end() {}

  log() {
    return null;
  }

  list() {
    return [];
  }

  listActive() {
    return [];
  }
}
```

Change the export to:

```js
module.exports = { UsageLogger, NullUsageLogger };
```

```bash
node test/unit.js
```

Expected: new test passes, `0 failed`.

Commit:

```bash
git add test/unit.js packages/server/src/usage/logger.js
git commit -m "usage: add NullUsageLogger for traffic that must not be logged"
```

---

## Task 3: Model allow-list helper (TDD)

### 3a. Failing test

```js
  console.log('Remote model allow-list');
  await test('cleanRemoteModels keeps sane ids, drops junk, and dedupes', () => {
    const { cleanRemoteModels } = require('../packages/server/src/remote/access');
    assert.deepStrictEqual(
      cleanRemoteModels([' llama3 ', 'llama3', '', null, 42, 'x'.repeat(500), 'qwen2.5']),
      ['llama3', 'qwen2.5']
    );
    assert.deepStrictEqual(cleanRemoteModels('nope'), []);
    assert.deepStrictEqual(cleanRemoteModels(undefined), []);
  });
```

```bash
node test/unit.js
```

Expected: `Cannot find module '.../remote/access'`.

### 3b. Create `packages/server/src/remote/access.js`

```js
'use strict';

// Bounds on a user's remote model allow-list. The list is stored in
// users.json, so it must never grow without limit from a bad request.
const MAX_MODELS = 200;
const MAX_ID_LENGTH = 200;

/** Keep only non-empty, reasonably sized, deduped model id strings. */
function cleanRemoteModels(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || id.length > MAX_ID_LENGTH || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/**
 * Set of model ids a user may call through the tunnel.
 *
 * Always returns a Set (an empty Set means "nothing allowed"), so the proxy
 * treats remote users as deny-by-default. `null` is reserved for the LAN proxy,
 * which passes no gate at all.
 */
function allowedModelsFor(store, username) {
  return new Set(store.getRemoteModels(username));
}

module.exports = { cleanRemoteModels, allowedModelsFor, MAX_MODELS, MAX_ID_LENGTH };
```

```bash
node test/unit.js
```

Expected: passes, `0 failed`.

Commit:

```bash
git add test/unit.js packages/server/src/remote/access.js
git commit -m "remote: model allow-list validation helpers"
```

---

## Task 4: Tunnel URL parsing (TDD)

### 4a. Failing test

```js
  console.log('Cloudflare tunnel');
  await test('parseTunnelUrl finds the quick-tunnel URL and ignores other lines', () => {
    const { parseTunnelUrl } = require('../packages/server/src/remote/tunnel');
    const line =
      '2026-12-10T21:01:27Z INF |  https://plain-fox-tries-carefully.trycloudflare.com  |';
    assert.strictEqual(parseTunnelUrl(line), 'https://plain-fox-tries-carefully.trycloudflare.com');
    assert.strictEqual(parseTunnelUrl('INF Registered tunnel connection'), null);
    assert.strictEqual(parseTunnelUrl(''), null);
    assert.strictEqual(parseTunnelUrl(undefined), null);
  });
```

```bash
node test/unit.js
```

Expected: `Cannot find module '.../remote/tunnel'`.

### 4b. Create `packages/server/src/remote/tunnel.js` with the parser only

```js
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
```

Add `module.exports = { parseTunnelUrl };` at the end for now (Task 5 extends it).

```bash
node test/unit.js
```

Expected: passes.

Commit:

```bash
git add test/unit.js packages/server/src/remote/tunnel.js
git commit -m "remote: parse cloudflared quick-tunnel URL"
```

---

## Task 5: Tunnel manager lifecycle (TDD)

### 5a. Failing test

```js
  await test('tunnel manager reports the URL, restarts after a crash, and stops', async () => {
    const { EventEmitter } = require('events');
    const { createTunnelManager } = require('../packages/server/src/remote/tunnel');

    const spawned = [];
    const spawnImpl = (cmd, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        proc.emit('exit', 0);
      };
      spawned.push({ proc, cmd, args });
      return proc;
    };

    const manager = createTunnelManager({
      cloudflaredPath: 'cloudflared',
      targetUrl: 'http://127.0.0.1:8099',
      spawnImpl,
      restartDelayMs: 10,
      maxRestarts: 2,
    });

    manager.start();
    assert.strictEqual(spawned.length, 1);
    assert.deepStrictEqual(spawned[0].args, [
      'tunnel',
      '--url',
      'http://127.0.0.1:8099',
      '--no-autoupdate',
    ]);
    assert.strictEqual(manager.status().status, 'starting');

    spawned[0].proc.stderr.emit(
      'data',
      'INF |  https://plain-fox-tries-carefully.trycloudflare.com  |\n'
    );
    assert.strictEqual(manager.status().status, 'running');
    assert.strictEqual(manager.status().url, 'https://plain-fox-tries-carefully.trycloudflare.com');

    // A crash restarts after the delay, up to maxRestarts.
    spawned[0].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 2);

    spawned[1].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 3);

    spawned[2].proc.emit('exit', 1);
    await sleep(40);
    assert.strictEqual(spawned.length, 3, 'gives up after maxRestarts');
    assert.strictEqual(manager.status().status, 'failed');

    manager.stop();
    assert.strictEqual(manager.status().status, 'stopped');
  });
```

```bash
node test/unit.js
```

Expected: `createTunnelManager is not a function`.

### 5b. Extend `packages/server/src/remote/tunnel.js`

Replace the export line with the full implementation:

```js
/**
 * Owns one cloudflared child process.
 *
 * Quick mode runs `cloudflared tunnel --url <target>` and reads the public
 * hostname off stderr. Token mode runs `cloudflared tunnel run --token <t>`
 * for a named tunnel whose hostname is configured in Cloudflare; the caller
 * supplies that hostname as `publicUrl`.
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
  spawnImpl = spawn,
  restartDelayMs = 5000,
  maxRestarts = 5,
} = {}) {
  let child = null;
  let url = publicUrl || '';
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
  }

  function start() {
    if (child) return status;
    stopping = false;
    status = 'starting';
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
```

```bash
node test/unit.js
```

Expected: passes, `0 failed`. If the "gives up after maxRestarts" assertion is
flaky, the cause is the 10ms delay plus `sleep(40)`; keep those numbers.

Commit:

```bash
git add test/unit.js packages/server/src/remote/tunnel.js
git commit -m "remote: cloudflared tunnel manager with restart and status"
```

---

## Task 6: Remote auth middleware (TDD)

### 6a. Failing test

```js
  console.log('Remote auth middleware');
  await test('requireRemoteKey accepts only a remote key, never a session or LAN token', () => {
    const dir = tmpDir('lmr-remote-auth-');
    try {
      const store = createDataStore(dir);
      const { token: lanToken } = store.createUser({ username: 'dave' });
      const { token: remoteToken } = store.mintRemoteKey('dave');
      const { buildRemoteMiddleware } = require('../packages/server/src/auth/middleware');
      const { requireRemoteKey } = buildRemoteMiddleware(store);

      const make = (headers, cookies) => {
        const req = { headers, cookies };
        let code = 0;
        let body = null;
        const res = {
          status(c) {
            code = c;
            return res;
          },
          json(payload) {
            body = payload;
            return res;
          },
        };
        let nexted = false;
        return { req, res, next: () => { nexted = true; }, get: () => ({ code, body, nexted }) };
      };

      let t = make({ authorization: `Bearer ${remoteToken}` }, {});
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().nexted, true);
      assert.strictEqual(t.req.user.username, 'dave');

      t = make({ authorization: `Bearer ${lanToken}` }, {});
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().code, 401);
      assert.strictEqual(t.get().nexted, false);

      t = make({}, { lmr_session: 'whatever' });
      requireRemoteKey(t.req, t.res, t.next);
      assert.strictEqual(t.get().code, 401);
    } finally {
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `buildRemoteMiddleware is not a function`.

### 6b. Implement in `packages/server/src/auth/middleware.js`

Add before the final export:

```js
/**
 * Middleware for the tunnel-facing app. Only a per-user remote key is accepted:
 * dashboard session cookies and LAN API tokens are rejected on purpose, so a
 * browser session or a LAN credential can never be replayed through the tunnel.
 */
function buildRemoteMiddleware(store) {
  function requireRemoteKey(req, res, next) {
    const header = req.headers['authorization'] || '';
    const presented = header.startsWith(BEARER_PREFIX)
      ? header.slice(BEARER_PREFIX.length).trim()
      : '';
    const user = presented ? store.getUserByRemoteKey(presented) : null;
    if (!user) {
      return res.status(401).json({
        type: 'error',
        error: { message: 'invalid remote API key', type: 'invalid_request_error' },
      });
    }
    req.user = user;
    req.token = null;
    next();
  }

  return { requireRemoteKey };
}
```

Change the export to:

```js
module.exports = { buildMiddleware, buildRemoteMiddleware };
```

```bash
node test/unit.js
```

Expected: passes.

Commit:

```bash
git add test/unit.js packages/server/src/auth/middleware.js
git commit -m "auth: remote-key-only middleware for tunnel traffic"
```

---

## Task 7: Model gate in the proxy and media proxy (TDD)

### 7a. Failing test (model listing)

```js
  console.log('Proxy model gate');
  await test('handleModels lists only models the gate allows', async () => {
    const { createProxy } = require('../packages/server/src/proxy/proxy');
    const { NullUsageLogger } = require('../packages/server/src/usage/logger');
    const dir = tmpDir('lmr-gate-');
    try {
      const store = createDataStore(dir);
      store.createUser({ username: 'erin' });
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'n1',
        username: 'erin',
        host: '127.0.0.1',
        port: 9,
        token: 't',
        models: [{ model: 'm1' }, { model: 'm2' }],
      });
      const proxy = createProxy({
        registry,
        usageLogger: new NullUsageLogger(),
        proxyTimeoutMs: 1000,
        allowedModels: () => new Set(['m1']),
      });
      let body = null;
      await proxy.handleModels({}, { json: (payload) => { body = payload; } });
      assert.deepStrictEqual(body.data.map((m) => m.id), ['m1']);
    } finally {
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `body.data` holds both ids, so the assertion fails with
`['m1','m2']` vs `['m1']` (or the run errors on the gate not filtering).

### 7b. Implement gate in `packages/server/src/proxy/proxy.js`

Change the signature:

```js
function createProxy({ registry, usageLogger, proxyTimeoutMs, mediaTimeoutMs, allowedModels = null }) {
  const chatOpenAI = createHandler({ format: 'openai', registry, usageLogger, proxyTimeoutMs, allowedModels });
  const media = createMediaProxy({
    registry,
    usageLogger,
    mediaTimeoutMs: mediaTimeoutMs || proxyTimeoutMs,
    allowedModels,
  });
```

Change the returned handlers:

```js
  return {
    handleModels: handleModels(registry, allowedModels),
    handleMessages: createHandler({ format: 'anthropic', registry, usageLogger, proxyTimeoutMs, allowedModels }),
```

Change `handleModels`:

```js
function handleModels(registry, allowedModels) {
  return async function handler(req, res) {
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    const hosts = registry.listHosts({ onlineOnly: true });
    const seen = new Set();
    const data = [];
    for (const host of hosts) {
      for (const model of host.models || []) {
        const id = typeof model === 'string' ? model : model && model.model;
        if (!id || seen.has(id)) continue;
        if (allowed && !allowed.has(id)) continue;
        seen.add(id);
```

(Keep the rest of the object literal unchanged.)

In `createHandler`, change the signature and add the gate right after the
missing-model check:

```js
function createHandler({ format, registry, usageLogger, proxyTimeoutMs, allowedModels = null }) {
  return async function handler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const model = body.model;
    if (!model) {
      return sendError(res, format, 400, 'missing model');
    }
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    if (allowed && !allowed.has(model)) {
      return sendError(res, format, 403, `model "${model}" is not enabled for remote access`);
    }
```

### 7c. Implement gate in `packages/server/src/proxy/media.js`

Change `createMediaProxy` to accept and forward the gate:

```js
function createMediaProxy({ registry, usageLogger, mediaTimeoutMs, allowedModels = null }) {
  const timeoutMs = mediaTimeoutMs || 600000;
  const handler = (modality) =>
    createMediaHandler({ modality, registry, usageLogger, timeoutMs, allowedModels });
```

Change `createMediaHandler` signature and add the gate after the missing-model
check:

```js
function createMediaHandler({ modality, registry, usageLogger, timeoutMs, allowedModels = null }) {
  return async function handler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const model = body.model;
    if (!model || typeof model !== 'string') {
      return sendMediaError(res, 400, 'missing model');
    }
    const allowed = typeof allowedModels === 'function' ? allowedModels(req) : null;
    if (allowed && !allowed.has(model)) {
      return sendMediaError(res, 403, `model "${model}" is not enabled for remote access`);
    }
```

```bash
node test/unit.js && node test/media.js
```

Expected: both suites end `0 failed`. `test/media.js` proves the media path still
works with no gate.

Commit:

```bash
git add test/unit.js packages/server/src/proxy/proxy.js packages/server/src/proxy/media.js
git commit -m "proxy: optional per-user model gate for remote traffic"
```

---

## Task 8: Remote app (TDD, end to end through a fake host)

### 8a. Failing test

```js
  console.log('Remote app');
  await test('remote app authenticates with a remote key, gates models, and logs nothing', async () => {
    const http = require('http');
    const { createRemoteApp } = require('../packages/server/src/remote/remote-app');
    const dir = tmpDir('lmr-remote-app-');
    let upstream = null;
    let app = null;
    try {
      // Fake host backend speaking the host SSE contract.
      upstream = http.createServer((req, res) => {
        if (req.url !== '/lmr/host' || req.method !== 'POST') {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n'
        );
        res.write(
          'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

      const store = createDataStore(dir);
      const { token: lanToken } = store.createUser({ username: 'frank' });
      const { token: remoteToken } = store.mintRemoteKey('frank');
      store.setRemoteModels('frank', ['m1']);
      const registry = new Registry(store);
      registry.registerHost({
        nodeId: 'n1',
        username: 'frank',
        host: '127.0.0.1',
        port: upstream.address().port,
        token: 'host-token',
        models: [{ model: 'm1' }, { model: 'm2' }],
      });

      app = createRemoteApp({ store, registry, proxyTimeoutMs: 5000, mediaTimeoutMs: 5000 });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        // No key.
        let res = await fetch(`${base}/v1/models`);
        assert.strictEqual(res.status, 401);

        // LAN token is not a remote key.
        res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${lanToken}` },
        });
        assert.strictEqual(res.status, 401);

        // The allow-list is all the caller sees.
        res = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        assert.strictEqual(res.status, 200);
        const listed = await res.json();
        assert.deepStrictEqual(listed.data.map((m) => m.id), ['m1']);

        // A model that is not enabled is refused before routing.
        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'm2', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 403);

        // An enabled model works end to end.
        res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteToken}` },
          body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.strictEqual(res.status, 200);
        const completion = await res.json();
        assert.strictEqual(completion.choices[0].message.content, 'hi');

        // Nothing from the remote path reached the log or the totals.
        assert.deepStrictEqual(store.listUsage({}), []);
        assert.strictEqual((store.getUserByUsername('frank') && store.userTotals.frank.requests) || 0, 0);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      if (upstream) await new Promise((resolve) => upstream.close(resolve));
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `Cannot find module '.../remote/remote-app'`.

### 8b. Export `asyncHandler` from `packages/server/src/app.js`

Change the last line of `packages/server/src/app.js` to:

```js
module.exports = { createApp, parseCookies, asyncHandler };
```

### 8c. Create `packages/server/src/remote/remote-app.js`

```js
'use strict';

const express = require('express');
const { createProxy } = require('../proxy/proxy');
const { buildRemoteMiddleware } = require('../auth/middleware');
const { NullUsageLogger } = require('../usage/logger');
const { allowedModelsFor } = require('./access');
const { asyncHandler } = require('../app');

/**
 * The tunnel-facing Express app.
 *
 * It mounts only the model endpoints, requires a per-user remote key, filters
 * every model through that user's allow-list, and uses a NullUsageLogger so
 * remote traffic never appears in the dashboard's request log, active list, or
 * lifetime totals. No dashboard, no /api routes, no session cookies.
 */
function createRemoteApp({ store, registry, proxyTimeoutMs, mediaTimeoutMs }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const { requireRemoteKey } = buildRemoteMiddleware(store);
  const proxy = createProxy({
    registry,
    usageLogger: new NullUsageLogger(),
    proxyTimeoutMs,
    mediaTimeoutMs,
    allowedModels: (req) => allowedModelsFor(store, req.user.username),
  });

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  app.get('/v1/models', requireRemoteKey, asyncHandler(proxy.handleModels));
  app.post('/v1/messages', requireRemoteKey, asyncHandler(proxy.handleMessages));
  app.post('/v1/chat/completions', requireRemoteKey, asyncHandler(proxy.handleChatCompletions));
  app.post('/v1/images/generations', requireRemoteKey, asyncHandler(proxy.handleImageGenerations));
  app.post('/v1/audio/speech', requireRemoteKey, asyncHandler(proxy.handleAudioSpeech));
  app.post('/v1/videos/generations', requireRemoteKey, asyncHandler(proxy.handleVideoGenerations));

  app.use((req, res) => {
    res.status(404).json({ error: { message: 'not found' } });
  });

  return app;
}

module.exports = { createRemoteApp };
```

Note: requiring `../app` pulls in `createApp` too, which is fine because
`app.js` has no dependency on the remote modules. Do not add one later.

```bash
node test/unit.js
```

Expected: the remote app test passes, `0 failed`.

Commit:

```bash
git add test/unit.js packages/server/src/app.js packages/server/src/remote/remote-app.js
git commit -m "remote: tunnel-facing app with per-user keys and no usage logging"
```

---

## Task 9: Persisted remote state (TDD)

### 9a. Failing test

```js
  console.log('Remote state');
  await test('remote state defaults to disabled and persists patches', () => {
    const { createRemoteState } = require('../packages/server/src/remote/state');
    const dir = tmpDir('lmr-remote-state-');
    try {
      const fresh = createRemoteState(dir);
      assert.deepStrictEqual(fresh.get(), { enabled: false, publicUrl: '' });
      fresh.set({ enabled: true });
      const reopened = createRemoteState(dir);
      assert.strictEqual(reopened.get().enabled, true);
    } finally {
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `Cannot find module '.../remote/state'`.

### 9b. Create `packages/server/src/remote/state.js`

```js
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Persisted Remote Access switch, stored as <data dir>/remote.json.
 *
 * Deliberately a plain synchronous write: the file holds two small fields and a
 * crash mid-write falls back to the "disabled" default, which is the safe state.
 */
function createRemoteState(dataDir) {
  const file = path.join(dataDir, 'remote.json');
  let current = { enabled: false, publicUrl: '' };

  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      current = {
        enabled: parsed.enabled === true,
        publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : '',
      };
    }
  } catch {
    /* no state file yet */
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
    } catch (err) {
      console.error(`[remote] failed to save state: ${err.message}`);
    }
  }

  return {
    get: () => ({ ...current }),
    set(patch) {
      current = { ...current, ...patch };
      save();
      return { ...current };
    },
  };
}

module.exports = { createRemoteState };
```

```bash
node test/unit.js
```

Expected: passes.

Commit:

```bash
git add test/unit.js packages/server/src/remote/state.js
git commit -m "remote: persist remote access enabled state"
```

---

## Task 10: Remote service (listener plus tunnel) (TDD)

### 10a. Failing test

```js
  await test('remote service enables, reports status, and disables', async () => {
    const http = require('http');
    const { EventEmitter } = require('events');
    const { createRemoteService } = require('../packages/server/src/remote/remote-service');
    const dir = tmpDir('lmr-remote-service-');
    const spawned = [];
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => proc.emit('exit', 0);
      spawned.push(proc);
      return proc;
    };
    try {
      const store = createDataStore(dir);
      const registry = new Registry(store);
      const service = createRemoteService({
        store,
        registry,
        dataDir: dir,
        remotePort: 0, // ephemeral for the test
        cloudflaredPath: 'cloudflared',
        proxyTimeoutMs: 1000,
        mediaTimeoutMs: 1000,
        spawnImpl,
        listenPort: 0,
        log: () => {},
      });

      let status = service.status();
      assert.strictEqual(status.enabled, false);
      assert.strictEqual(status.status, 'stopped');

      status = await service.enable();
      assert.strictEqual(status.enabled, true);
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(status.status, 'starting');
      assert.ok(status.targetUrl.startsWith('http://127.0.0.1:'));

      spawned[0].stderr.emit('data', 'INF |  https://abc-def-ghi.trycloudflare.com  |\n');
      status = service.status();
      assert.strictEqual(status.status, 'running');
      assert.strictEqual(status.url, 'https://abc-def-ghi.trycloudflare.com');

      status = service.disable();
      assert.strictEqual(status.enabled, false);
      assert.strictEqual(status.status, 'stopped');
    } finally {
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `Cannot find module '.../remote/remote-service'`.

### 10b. Create `packages/server/src/remote/remote-service.js`

```js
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
    state.set({ enabled: true });
    await listen();
    if (!tunnel) {
      tunnel = tunnelFactory({
        cloudflaredPath,
        targetUrl: `http://127.0.0.1:${boundPort}`,
        token: tunnelToken,
        publicUrl,
        log,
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
    state.set({ enabled: false, publicUrl: '' });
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
    const url = (t && t.url) || saved.publicUrl || '';
    return {
      enabled: saved.enabled,
      status: saved.enabled ? (t ? t.status : 'starting') : 'stopped',
      url,
      error: (t && t.error) || '',
      targetUrl: t ? t.targetUrl : '',
      port: boundPort,
      cloudflaredPath,
      tokenMode: !!(t && t.tokenMode),
    };
  }

  return { enable, disable, resume, shutdown, status };
}

module.exports = { createRemoteService };
```

```bash
node test/unit.js
```

Expected: passes, `0 failed`.

Commit:

```bash
git add test/unit.js packages/server/src/remote/remote-service.js
git commit -m "remote: service owning the listener and tunnel lifecycle"
```

---

## Task 11: Config values

### 11a. Failing test

```js
  console.log('Remote config');
  await test('loadConfig derives the remote port and cloudflared settings', () => {
    const dir = tmpDir('lmr-remote-config-');
    try {
      const config = loadConfig({
        LMR_DATA_DIR: dir,
        PORT: '9100',
        CLOUDFLARED_PATH: 'C:/tools/cloudflared.exe',
        CLOUDFLARE_TUNNEL_TOKEN: 'tok',
        REMOTE_PUBLIC_URL: 'https://models.example.com',
      });
      assert.strictEqual(config.remotePort, 9101);
      assert.strictEqual(config.remoteBind, '127.0.0.1');
      assert.strictEqual(config.cloudflaredPath, 'C:/tools/cloudflared.exe');
      assert.strictEqual(config.tunnelToken, 'tok');
      assert.strictEqual(config.remotePublicUrl, 'https://models.example.com');
    } finally {
      rmrf(dir);
    }
  });
```

```bash
node test/unit.js
```

Expected: `config.remotePort` is `undefined`.

### 11b. Implement in `packages/server/src/config.js`

Replace the return block of `loadConfig` with:

```js
  const port = parseInt(env.PORT, 10) || DEFAULT_SERVER_PORT;

  return {
    port,
    hostBind: env.HOST_BIND || '0.0.0.0',
    dataDir,
    sessionSecret,
    signupKey,
    heartbeatTTL: parseInt(env.HEARTBEAT_TTL, 10) || 45000,
    proxyTimeoutMs: parseInt(env.PROXY_TIMEOUT_MS, 10) || 120000,
    // Media generation (especially video) routinely outlives a chat request.
    mediaTimeoutMs: parseInt(env.MEDIA_TIMEOUT_MS, 10) || 600000,
    // Remote Access: a loopback-only listener that cloudflared tunnels out, so
    // the LAN port stays private. Default is PORT + 1 (8080 -> 8081).
    remotePort: parseInt(env.REMOTE_PORT, 10) || port + 1,
    remoteBind: '127.0.0.1',
    cloudflaredPath: env.CLOUDFLARED_PATH || 'cloudflared',
    tunnelToken: env.CLOUDFLARE_TUNNEL_TOKEN || '',
    remotePublicUrl: env.REMOTE_PUBLIC_URL || '',
  };
```

```bash
node test/unit.js
```

Expected: passes.

Commit:

```bash
git add test/unit.js packages/server/src/config.js
git commit -m "config: remote access port, cloudflared path, tunnel token"
```

---

## Task 12: Wire the service into the server

### 12a. Edit `packages/server/src/index.js`

Add the import:

```js
const { createRemoteService } = require('./remote/remote-service');
```

After `const middleware = buildMiddleware(store, config.sessionSecret);` add:

```js
  const remote = createRemoteService({
    store,
    registry,
    dataDir: config.dataDir,
    remotePort: config.remotePort,
    cloudflaredPath: config.cloudflaredPath,
    tunnelToken: config.tunnelToken,
    publicUrl: config.remotePublicUrl,
    proxyTimeoutMs: config.proxyTimeoutMs,
    mediaTimeoutMs: config.mediaTimeoutMs,
  });
```

Pass it to `createApp`:

```js
  const { app } = createApp({
    store,
    registry,
    usageLogger,
    proxy,
    middleware,
    remote,
    sessionSecret: config.sessionSecret,
    signupKey: config.signupKey,
  });
```

Inside the `app.listen` callback, after the signup-key lines, add:

```js
    if (remote.status().enabled) {
      console.log(`[server] remote access resuming (tunnel: ${remote.status().status})`);
    }
```

After `updater.start();` add:

```js
  // Resume a saved Remote Access setting (disabled by default).
  remote.resume().catch((err) => console.error('[remote] resume failed:', err.message));
```

In `shutdown`, before `clearInterval(sweep);` add:

```js
    remote.shutdown().catch(() => {});
```

Also call `remote.shutdown()` in the updater's `onClose` before `server.close(...)`:

```js
      remote.shutdown().catch(() => {});
```

### 12b. Verify nothing is broken yet

```bash
node --check packages/server/src/index.js
node test/unit.js
```

Expected: `node --check` prints nothing, tests still `0 failed`.

Commit:

```bash
git add packages/server/src/index.js
git commit -m "server: start and resume remote access from config"
```

---

## Task 13: Dashboard API routes

### 13a. Edit `packages/server/src/app.js`

Change the `createApp` signature:

```js
function createApp({
  store,
  registry,
  usageLogger,
  proxy,
  middleware,
  remote,
  sessionSecret,
  signupKey,
}) {
```

Add `cleanRemoteModels` to the imports at the top:

```js
const { cleanRemoteModels } = require('./remote/access');
```

Add a `remoteInfo` helper above `createApp`:

```js
/** Shape the dashboard needs: settings, tunnel state, key state, model lists. */
function remoteInfo({ remote, store, registry, username }) {
  const status = remote ? remote.status() : { enabled: false, status: 'stopped', url: '', error: '', port: null };
  const available = new Set();
  for (const host of registry.listHosts({ onlineOnly: true })) {
    for (const model of host.models || []) {
      const id = typeof model === 'string' ? model : model && model.model;
      if (id) available.add(id);
    }
  }
  const models = store.getRemoteModels(username);
  for (const id of models) available.add(id);
  return {
    ...status,
    hasKey: !!store.getUserByUsername(username).remoteKeyHash,
    models,
    availableModels: [...available].sort(),
  };
}
```

Add the routes inside `createApp`, after the Users section and before
`// ---- Usage`:

```js
  // ---- Remote access -----------------------------------------------------

  app.get('/api/remote', middleware.requireSession, (req, res) => {
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  });

  app.post('/api/remote/enable', middleware.requireSession, asyncHandler(async (req, res) => {
    if (!remote) return res.status(503).json({ error: { message: 'remote access is unavailable' } });
    await remote.enable();
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  }));

  app.post('/api/remote/disable', middleware.requireSession, asyncHandler(async (req, res) => {
    if (!remote) return res.status(503).json({ error: { message: 'remote access is unavailable' } });
    await remote.disable();
    return res.json(remoteInfo({ remote, store, registry, username: req.user.username }));
  }));

  // Mint (or rotate) the caller's remote key. Shown once, like the LAN token.
  app.post('/api/remote/key', middleware.requireSession, (req, res) => {
    const minted = store.mintRemoteKey(req.user.username);
    return res.json({
      key: minted.token,
      warn: 'save this key; it is shown only once',
      remote: remoteInfo({ remote, store, registry, username: req.user.username }),
    });
  });

  app.delete('/api/remote/key', middleware.requireSession, (req, res) => {
    store.revokeRemoteKey(req.user.username);
    return res.json({ ok: true, remote: remoteInfo({ remote, store, registry, username: req.user.username }) });
  });

  app.put('/api/remote/models', middleware.requireSession, (req, res) => {
    const models = cleanRemoteModels((req.body || {}).models);
    const saved = store.setRemoteModels(req.user.username, models);
    return res.json({ models: saved, remote: remoteInfo({ remote, store, registry, username: req.user.username }) });
  });
```

Note: `createApp` already defines `asyncHandler` above, so the new routes use it.

### 13b. Verify by hand (no dashboard UI yet)

```bash
rm -rf "$TMPDIR/lmr-remote-manual" 2>/dev/null
LMR_DATA_DIR="$TMPDIR/lmr-remote-manual" PORT=8096 node packages/server/src/index.js
```

In a second terminal:

```bash
KEY=$(cat "$TMPDIR/lmr-remote-manual/signup-key")
curl -s -X POST localhost:8096/api/signup -H 'Content-Type: application/json' \
  -d "{\"username\":\"manual\",\"signupKey\":\"$KEY\"}"
```

Expected: JSON with `username`, a single-use `token`, and a `warn` field. Then,
using the LAN token from that response:

```bash
curl -s localhost:8096/api/remote -H 'Content-Type: application/json' \
  -c cookies.txt -X POST localhost:8096/api/login -H 'Content-Type: application/json' \
  -d '{"username":"manual","token":"<token>"}' >/dev/null
curl -s localhost:8096/api/remote -b cookies.txt
```

Expected: `{"enabled":false,"status":"stopped","url":"","error":"","port":null,...,"hasKey":false,"models":[],"availableModels":[]}`.

```bash
curl -s -X PUT localhost:8096/api/remote/models -b cookies.txt \
  -H 'Content-Type: application/json' -d '{"models":["a","a",""]}'
```

Expected: `"models":["a"]`. Stop the server with Ctrl+C.

Commit:

```bash
git add packages/server/src/app.js
git commit -m "api: remote access status, toggle, key, and model routes"
```

---

## Task 14: Server Config tab markup

### 14a. Replace the placeholder in `packages/server/src/static/index.html`

Replace:

```html
      <div id="view-config" class="hidden">
        <div class="config-blank"></div>
      </div>
```

with:

```html
      <div id="view-config" class="hidden">
        <section class="card remote-card">
          <h2>Remote Access</h2>
          <p class="muted small">
            Publishes the model endpoints through a Cloudflare tunnel so they can be
            reached outside the LAN. Only remote keys work through the tunnel, only the
            models you tick below are routable, and remote requests are not written to
            the usage log.
          </p>

          <div class="remote-row">
            <button type="button" id="remote-toggle" data-enabled="0">Enable remote access</button>
            <span id="remote-status" class="muted small">Checking…</span>
          </div>

          <div class="remote-row">
            <span class="remote-label">Public URL</span>
            <code id="remote-url">n/a</code>
            <button type="button" id="remote-copy-url" class="secondary hidden">Copy</button>
          </div>

          <p id="remote-note" class="muted small"></p>
        </section>

        <section class="card remote-card">
          <h2>Your remote key</h2>
          <p class="muted small">
            A remote key is separate from your LAN API token. It only works through the
            tunnel, and it can be revoked without affecting anything on the LAN.
          </p>
          <div class="remote-row">
            <span id="remote-key-state" class="muted small">no remote key yet</span>
            <button type="button" id="remote-generate-key">Generate key</button>
            <button type="button" id="remote-revoke-key" class="secondary">Revoke</button>
          </div>
          <div id="remote-key-out" class="copy-row hidden">
            <code id="remote-key-value"></code>
            <button type="button" id="remote-copy-key" class="secondary">Copy</button>
          </div>
        </section>

        <section class="card remote-card">
          <h2>Models available remotely</h2>
          <p class="muted small">
            Only ticked models can be called with your remote key. Models must also be
            hosted by an online node to answer.
          </p>
          <div id="remote-models" class="model-picker"></div>
          <p id="remote-models-empty" class="muted small hidden">No pooled models are online yet.</p>
          <div class="remote-row">
            <button type="button" id="remote-save-models">Save models</button>
            <span id="remote-save-status" class="muted small"></span>
          </div>
        </section>
      </div>
```

### 14b. Replace the placeholder CSS in `packages/server/src/static/dashboard.css`

Replace the `/* ---- Server config tab ... */` block (the `.config-blank` rule and
its comment) with:

```css
/* ---- Server config tab ------------------------------------------------ */

.remote-card { margin-bottom: 16px; }
.remote-card h2 { margin-top: 0; }
.remote-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 10px 0; }
.remote-label { min-width: 90px; color: var(--muted); font-size: 13px; }
.model-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 6px 16px;
  max-height: 260px;
  overflow: auto;
  padding: 8px 0;
}
.model-picker label { display: flex; align-items: center; gap: 8px; font-size: 13px; }
```

Do not touch the other blocks. `--muted` may not exist in this stylesheet; check
`packages/server/src/static/dashboard.css` for the muted-text variable name and
use the one already used by `.muted` instead of inventing one.

Verify the page loads:

```bash
LMR_DATA_DIR="$TMPDIR/lmr-remote-manual" PORT=8096 node packages/server/src/index.js
```

Open `http://localhost:8096/`, sign in, click `Server Config`.

Expected: three cards render, the toggle says "Enable remote access", the public
URL shows `n/a`, the models list is empty with the "No pooled models are online
yet." note. Console has no errors.

Commit:

```bash
git add packages/server/src/static/index.html packages/server/src/static/dashboard.css
git commit -m "dashboard: remote access cards on the server config tab"
```

---

## Task 15: Dashboard wiring

### 15a. Add element references in `packages/server/src/static/dashboard.js`

Inside the `els` object, after `usersBody`:

```js
  remoteToggle: document.getElementById('remote-toggle'),
  remoteStatus: document.getElementById('remote-status'),
  remoteUrl: document.getElementById('remote-url'),
  remoteCopyUrl: document.getElementById('remote-copy-url'),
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
```

### 15b. Call `loadRemote()` when the config tab opens

In `showViewTab`, after `if (name === 'chat') els.chatInput.focus();` add:

```js
  if (name === 'config') loadRemote();
```

### 15c. Add the remote section before the `refresh()` function

```js
// ---- Remote access -------------------------------------------------------

const remotePanel = { data: null, poll: null };

function describeRemote(data) {
  if (!data.enabled) return 'Remote access is off.';
  if (data.status === 'running') return 'Remote access is live.';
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
  els.remoteNote.textContent = data.enabled && data.url
    ? 'Point a client at this URL: ANTHROPIC_BASE_URL or OPENAI_BASE_URL, with your remote key as the bearer token.'
    : '';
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
```

Note: `api()` already sets `Content-Type: application/json`, so the DELETE and
PUT calls need no extra headers. `copyText` is defined earlier in the file.

### 15d. Manual verification with a fake cloudflared

Write a stub that mimics cloudflared output to
`$TMPDIR/fake-cloudflared.js`:

```js
// Prints a quick-tunnel URL, then idles until killed.
console.error('INF |  https://fake-tunnel-test.trycloudflare.com  |');
setInterval(() => {}, 1000);
```

Run the server pointing at it (Node is fine because the stub is a script, not an
exe; use a wrapper only on Windows if spawn refuses to execute it, in which case
create `fake-cloudflared.cmd` containing
`@"C:\Program Files\nodejs\node.exe" "%TMPDIR%\fake-cloudflared.js" %*` and pass
its path as `CLOUDFLARED_PATH`):

```bash
CLOUDFLARED_PATH="$TMPDIR/fake-cloudflared.cmd" LMR_DATA_DIR="$TMPDIR/lmr-remote-manual" \
  PORT=8096 node packages/server/src/index.js
```

In the dashboard: sign in, `Server Config`, click `Enable remote access`.

Expected: within ~3 seconds the status reads "Remote access is live." and the
public URL shows `https://fake-tunnel-test.trycloudflare.com`. Click `Disable
remote access`: status returns to "Remote access is off." and the server log
shows the tunnel stopping. Check `$TMPDIR/lmr-remote-manual/remote.json` flips
between `"enabled": true` and `"enabled": false`.

With no models ticked, hitting the tunnel target directly must fail closed:

```bash
curl -s -o /dev/null -w '%{http_code}\n' localhost:8097/v1/models
```

Expected: `401` (port 8097 is `PORT + 1` for `PORT=8096`).

Commit:

```bash
git add packages/server/src/static/dashboard.js
git commit -m "dashboard: drive remote access from the server config tab"
```

---

## Task 16: README and end-to-end check

### 16a. Add a README section

After the existing auth bullet list, add:

```markdown
## Remote access (Cloudflare tunnel)

The Server Config tab has a **Remote Access** card. Enabling it starts a second,
loopback-only listener (`127.0.0.1:REMOTE_PORT`, default `PORT + 1`) and exposes
it through a Cloudflare quick tunnel via `cloudflared`.

- Install `cloudflared` and make sure it is on `PATH`, or set `CLOUDFLARED_PATH`.
- Remote clients authenticate with a **remote key**, generated per user in the
  same card. LAN API tokens and dashboard session cookies never work through the
  tunnel.
- Each user ticks which models their remote key may call. Everything else is
  refused with `403`.
- Remote requests are **not** recorded in the usage log, the active request list,
  or lifetime per-user totals.

Point a client at the public URL:

```bash
export ANTHROPIC_BASE_URL=https://<tunnel-host>
export ANTHROPIC_AUTH_TOKEN=lmr_remote_...
```

Environment variables: `REMOTE_PORT`, `CLOUDFLARED_PATH`,
`CLOUDFLARE_TUNNEL_TOKEN` (named tunnel), `REMOTE_PUBLIC_URL` (hostname for a
named tunnel).
```

### 16b. Full suite

```bash
cd C:/localmodelrouter
npm test
node --check packages/server/src/app.js
node --check packages/server/src/index.js
node --check packages/server/src/remote/remote-app.js
node --check packages/server/src/remote/remote-service.js
node --check packages/server/src/remote/tunnel.js
node --check packages/server/src/static/dashboard.js
```

Expected: both suites `0 failed`, and every `node --check` is silent.

Commit:

```bash
git add README.md
git commit -m "docs: remote access via cloudflare tunnel"
```

---

## Tests / validation summary

TDD cycle per task: failing test appended to `test/unit.js`, run
`node test/unit.js` and read the expected failure, implement the minimum, rerun
to green, commit. New coverage added by this plan:

1. Store: mint, resolve, revoke, rotate, persist remote keys and model lists.
2. `NullUsageLogger` API parity.
3. `cleanRemoteModels` validation.
4. `parseTunnelUrl`.
5. Tunnel manager: args, URL detection, restart cap, stop.
6. `requireRemoteKey`: remote key only, LAN token and cookie rejected.
7. Proxy gate on `/v1/models`.
8. Remote app end to end: 401 without key, 401 with LAN token, filtered model
   list, 403 for a not-enabled model, 200 for an enabled model, and empty usage
   log plus zero lifetime totals afterwards.
9. Remote state persistence.
10. Remote service enable/status/disable.
11. Config defaults.

Manual validation: fake cloudflared run in Task 15d, plus a real one
(`CLOUDFLARED_PATH=/c/Users/info/.unsloth/studio/bin/cloudflared`) to confirm a
live `trycloudflare.com` URL and a successful curl of `/v1/models` with a remote
key from outside the LAN.

## Risks, tradeoffs, and open questions

- **No remote usage records at all.** The requirement is "nothing via remote
  should be logged in the request log". Because `store.logUsage()` is also what
  folds lifetime per-user totals, remote requests do not increment those either.
  If per-user remote counters are wanted later, add a counter that is not the
  request log. Flag this in the PR.
- **Cloudflare in the path.** Anyone with the tunnel URL can reach the remote
  listener; security rests on the per-user remote key plus the model allow-list.
  Keys are 32 random bytes, hashed at rest like LAN tokens. There is no rate
  limiting on failed key attempts; add it later if the tunnel is publicized.
- **Quick tunnels are ephemeral.** The URL changes every restart. Clients must be
  reconfigured. Named tunnels (`CLOUDFLARE_TUNNEL_TOKEN` plus
  `REMOTE_PUBLIC_URL`) give a stable hostname but need a Cloudflare account and
  DNS setup, which this plan does not automate.
- **`cloudflared` must be installed.** Missing binary surfaces as
  `status: failed` with an actionable message instead of crashing the server.
- **No admin gating.** Any signed-in account can toggle remote access for the
  whole server and see the public URL. This matches the current app (no roles,
  Users tab already visible to everyone). If that is wrong, add an `isAdmin` flag
  to users and gate `/api/remote/enable` and `/disable` before shipping.
- **Per-user model lists are advisory until a node is online.** A ticked model
  with no live host still returns 404 on use; the list is not pruned
  automatically.
- **Fresh `remote.json` write is not atomic.** A crash mid-write falls back to
  `enabled: false`, which is the safe default; the listener is loopback-only, so
  a lost flag never opens anything.
- **Open question (ask before implementing Task 14 if it matters):** should the
  models checklist show every pooled model, or only models this user's own hosts
  serve? The plan shows every online model, matching the existing dashboard's
  network-wide visibility.
