'use strict';

// Git-based auto-update for a running node process.
//
// Each process (server or client) creates one updater and calls start(). Every
// intervalMs it runs `git fetch` and compares local HEAD against the remote
// branch. When the remote has advanced past the local HEAD the process closes
// itself, pulls the update, runs `npm install`, and restarts a fresh copy of
// itself — in the same terminal when it was started from one, detached in the
// background otherwise. On Windows the previous process stays alive as a thin
// supervisor of the restarted copy in a terminal, because a non-detached child
// would otherwise be killed when its parent exits.
//
// Safety rules (these matter — an earlier version could restart itself
// forever and open a new console window on every pass):
//   * an update is only applied from a clean working tree,
//   * only fast-forward pulls are allowed (never create merge commits),
//   * `git pull` must actually move HEAD to the fetched remote SHA,
//   * a failed update never restarts the process,
//   * the restarted child verifies the expected HEAD and disables auto-update
//     for that run if the update did not take effect,
//   * a state file prevents retrying the same failed SHA after a supervisor
//     restart,
//   * detached children are spawned with windowsHide so Windows does not open
//     a new console window for every restart.
//
// Both processes share one lock file so they never `git pull` / `npm install`
// at the same time. A lock left behind by a crashed process is detected as
// stale and removed.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync, spawn } = require('child_process');

const DEFAULT_REMOTE = process.env.LMR_AUTO_UPDATE_REMOTE || 'origin';
const DEFAULT_BRANCH = 'main';
const DEFAULT_INTERVAL_MS = 60 * 1000; // 1 minute
const ENV_MIN_INTERVAL_MS = 5000;
const LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 2000;
const CLOSE_GRACE_MS = 5000;
const INITIAL_CHECK_DELAY_MS = 15000;
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
const GIT_TIMEOUT_MS = 120000;
const NPM_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// Set on the restarted child to the SHA it is expected to be running. If the
// child's HEAD does not match, auto-update is disabled for that process so a
// broken pull can never turn into an endless restart loop.
const RESTART_ENV = 'LMR_AUTO_UPDATE_EXPECT_SHA';

let logFile = null;

function now() {
  return new Date().toISOString();
}

function short(sha) {
  return sha ? sha.slice(0, 7) : '?';
}

function log(msg) {
  const line = `[${now()}] ${msg}`;
  try {
    console.log(line);
    if (logFile) fs.appendFileSync(logFile, line + '\n');
  } catch {
    // logging must never crash the app
  }
}

/**
 * Walk up from startDir looking for the directory that contains both `.git`
 * and `package.json` — the workspace root where `git`/`npm` commands must run.
 */
function findRepoRoot(startDir) {
  let dir = startDir;
  while (true) {
    if (fs.existsSync(path.join(dir, '.git')) && fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return startDir; // reached filesystem root; fall back to start
    dir = parent;
  }
}

function git(args, { cwd, stdio = 'pipe' } = {}) {
  // GIT_TERMINAL_PROMPT=0 prevents an unattended update from blocking forever
  // on a credential prompt; the timeout covers a hung network operation.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (stdio === 'inherit') {
    const res = spawnSync('git', args, {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      env,
    });
    if (res.error) throw res.error;
    return { status: res.status };
  }
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: GIT_TIMEOUT_MS,
    env,
  }).trim();
}

function detectBranch(repoRoot) {
  try {
    const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot });
    if (b && b !== 'HEAD') return b;
  } catch {
    // detached HEAD or not a repo — fall through to default
  }
  return DEFAULT_BRANCH;
}

function revParse(repoRoot, ref) {
  try {
    return git(['rev-parse', '--verify', ref], { cwd: repoRoot }) || null;
  } catch {
    return null;
  }
}

function isFastForward(repoRoot, fromSha, toSha) {
  const res = spawnSync('git', ['merge-base', '--is-ancestor', fromSha, toSha], {
    cwd: repoRoot,
    stdio: 'ignore',
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return res.status === 0;
}

function hasLocalChanges(repoRoot) {
  try {
    // Only tracked changes block an update; ignored/untracked files are fine.
    return git(['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot }) !== '';
  } catch {
    return true;
  }
}

function runNpmInstall(repoRoot) {
  const cmd = 'npm install --no-audit --no-fund';
  log(`[auto-update] $ ${cmd}`);
  const res = spawnSync(cmd, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: true,
    windowsHide: true,
    timeout: NPM_INSTALL_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) {
    log(`[auto-update] failed to run "${cmd}": ${res.error.message}`);
    return 1;
  }
  return res.status === 0 ? 0 : 1;
}

// ---- update lock ---------------------------------------------------------

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function isStaleLock(lockFile) {
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs > LOCK_TIMEOUT_MS) return true;
    const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (info && Number.isInteger(info.pid) && !isProcessAlive(info.pid)) return true;
  } catch {
    // Unreadable lock: stale if it is old, otherwise leave it alone.
    try {
      return Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_TIMEOUT_MS;
    } catch {
      return true;
    }
  }
  return false;
}

async function withLock(repoRoot, fn) {
  const lockFile = path.join(repoRoot, '.localmodelrouter', 'updates.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd;
  // Retry on EEXIST so two processes queuing on the same update don't clobber
  // node_modules by running git pull / npm install concurrently.
  while (true) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (isStaleLock(lockFile)) {
        log('[auto-update] removing stale update lock');
        try { fs.unlinkSync(lockFile); } catch { /* someone else removed it */ }
        continue;
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the update lock');
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }
  try {
    await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

// ---- failure memory ------------------------------------------------------

function stateFile(repoRoot) {
  return path.join(repoRoot, '.localmodelrouter', 'update-state.json');
}

function readState(repoRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(repoRoot), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(repoRoot, state) {
  try {
    const file = stateFile(repoRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  } catch {
    // best effort only
  }
}

function isCoolingDown(repoRoot, remoteSha) {
  const state = readState(repoRoot);
  return (
    state.failedSha === remoteSha &&
    typeof state.failedAt === 'number' &&
    Date.now() - state.failedAt < FAILURE_COOLDOWN_MS
  );
}

function recordFailure(repoRoot, remoteSha) {
  writeState(repoRoot, { failedSha: remoteSha, failedAt: Date.now() });
}

function clearFailure(repoRoot) {
  const state = readState(repoRoot);
  if (state.failedSha || state.failedAt) writeState(repoRoot, {});
}

// ---- updater -------------------------------------------------------------

/**
 * @param {object} opts
 * @param {string} opts.scriptPath absolute path to this process's entry point
 * @param {function((() => void)=)?} opts.onClose stop the app; invoke the passed
 *        callback once fully closed so the updater can restart
 * @param {string} [opts.cwd] repo root (auto-discovered if omitted)
 * @param {number} [opts.intervalMs] default 1 minute
 * @param {string} [opts.branch] branch to track (detected if omitted)
 * @param {string} [opts.logFile] alternate log file (for tests)
 */
function createAutoUpdater({ scriptPath, onClose, cwd, intervalMs, branch: requestedBranch, logFile: logFilePath }) {
  const repoRoot = path.resolve(cwd || findRepoRoot(__dirname));
  const entryPath = path.resolve(scriptPath);
  const branch = requestedBranch || process.env.LMR_AUTO_UPDATE_BRANCH || detectBranch(repoRoot);
  const requestedInterval = intervalMs || parseInt(process.env.LMR_AUTO_UPDATE_INTERVAL_MS, 10);
  let interval = requestedInterval || DEFAULT_INTERVAL_MS;
  if (!intervalMs && interval < ENV_MIN_INTERVAL_MS) interval = ENV_MIN_INTERVAL_MS;

  logFile = logFilePath || process.env.LMR_TEST_LOG || path.join(repoRoot, '.localmodelrouter', 'auto-update.log');
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch { /* ignore */ }

  const startedHead = revParse(repoRoot, 'HEAD');
  let disabledReason = null;
  const expectedSha = process.env[RESTART_ENV] || null;
  // The marker is only meaningful for this process; never leak it to unrelated
  // children (spawnSelf overwrites it with the next expected SHA).
  if (expectedSha) delete process.env[RESTART_ENV];

  if (expectedSha) {
    if (startedHead === expectedSha) {
      log(`[auto-update] restart verified at ${short(expectedSha)}`);
      clearFailure(repoRoot);
    } else {
      disabledReason =
        `restart was expected to land on ${short(expectedSha)} but HEAD is ${short(startedHead)}`;
      log(`[auto-update] WARNING: ${disabledReason}; auto-update disabled for this process`);
    }
  }

  let started = false;
  let applying = false;
  let restarting = false;
  let lastRemoteSha = null;
  let lastSkipSha = null;
  let timer = null;

  function spawnSelf(targetSha) {
    // If this process is attached to a terminal, keep the restarted copy in that
    // same terminal (inherit stdio). If it was started in the background, restart
    // detached so it keeps running without a console.
    //
    // Windows cannot do both: a child that is not detached is terminated the
    // moment its parent exits. In a terminal we therefore stay alive as a thin
    // supervisor of the child (see restart()), so the child keeps the terminal;
    // in the background we detach and exit.
    const inTerminal = Boolean(process.stdout.isTTY);
    const supervise = inTerminal && process.platform === 'win32';
    const detached = !inTerminal;
    try {
      const child = spawn(process.execPath, [entryPath, ...process.argv.slice(2)], {
        detached,
        stdio: inTerminal ? 'inherit' : 'ignore',
        cwd: repoRoot,
        windowsHide: detached, // no console window for detached restarts on Windows
        env: { ...process.env, [RESTART_ENV]: targetSha },
      });
      child.on('error', (err) => log(`[auto-update] restarted child failed: ${err.message}`));
      if (detached) child.unref();
      log(`[auto-update] restarted as pid ${child.pid}${inTerminal ? ' in this terminal' : ''}`);
      return { child, supervise };
    } catch (err) {
      log(`[auto-update] failed to restart: ${err.message}`);
      return null;
    }
  }

  function restart(targetSha, reason) {
    if (restarting) return;
    restarting = true;
    if (process.env.LMR_AUTO_UPDATE_DRY_RUN === '1') {
      log(`[auto-update] dry run: would restart (${reason})`);
      return;
    }
    log(`[auto-update] ${reason}; restarting`);
    let exited = false;
    const exitNow = () => {
      if (exited) return;
      exited = true;
      const spawned = spawnSelf(targetSha);
      if (spawned && spawned.supervise) {
        // Exiting now would kill the child on Windows. Stay alive as a thin
        // supervisor and hand the terminal (including Ctrl+C) to the child.
        process.removeAllListeners('SIGINT');
        process.removeAllListeners('SIGTERM');
        process.on('SIGINT', () => {});
        process.on('SIGTERM', () => {});
        spawned.child.on('exit', (code) => process.exit(code == null ? 0 : code));
        // A failed spawn emits 'error' but never 'exit'; don't hang forever.
        spawned.child.on('error', () => process.exit(1));
        return;
      }
      process.exit(0);
    };
    if (typeof onClose === 'function') {
      try {
        onClose(exitNow);
      } catch (err) {
        log(`[auto-update] onClose failed: ${err.message}`);
        exitNow();
        return;
      }
      // Don't hang forever if the server won't close: force the restart anyway.
      const timer = setTimeout(exitNow, CLOSE_GRACE_MS);
      timer.unref();
    } else {
      exitNow();
    }
  }

  async function applyUpdate(remoteSha, localSha) {
    if (applying || restarting) return;
    applying = true;
    let pulled = false;
    try {
      await withLock(repoRoot, async () => {
        // Re-check under the lock: another process may have already pulled.
        const headNow = revParse(repoRoot, 'HEAD');
        if (headNow === remoteSha) {
          log(`[auto-update] another process already applied ${short(remoteSha)}`);
          pulled = true;
          return;
        }
        if (headNow !== localSha) {
          throw new Error(`HEAD changed from ${short(localSha)} to ${short(headNow)} while waiting for the lock`);
        }
        if (hasLocalChanges(repoRoot)) {
          throw new Error('working tree has uncommitted changes');
        }
        if (!isFastForward(repoRoot, headNow, remoteSha)) {
          throw new Error(`cannot fast-forward ${short(headNow)} to ${short(remoteSha)} (local commits or divergence)`);
        }

        log(`[auto-update] pulling ${DEFAULT_REMOTE}/${branch} (${short(headNow)} -> ${short(remoteSha)})`);
        const pull = git(['pull', '--ff-only', DEFAULT_REMOTE, branch], { cwd: repoRoot, stdio: 'inherit' });
        if (pull.status !== 0) throw new Error(`git pull exited with code ${pull.status}`);

        const after = revParse(repoRoot, 'HEAD');
        if (after !== remoteSha) {
          throw new Error(
            `pull did not move HEAD to ${short(remoteSha)} (HEAD is ${short(after)}); refusing to restart`
          );
        }
        pulled = true;

        if (runNpmInstall(repoRoot) !== 0) {
          log('[auto-update] npm install failed; the updated code may need a manual restart');
        }
      });
    } catch (err) {
      log(`[auto-update] update failed: ${err.message}`);
      recordFailure(repoRoot, remoteSha);
      applying = false;
      return;
    }

    if (!pulled) {
      applying = false;
      return;
    }

    // Successful pull: restart exactly once. The child verifies HEAD, so this
    // cannot become a loop even if something unexpected happens.
    restart(remoteSha, `updated to ${short(remoteSha)}`);
  }

  function checkOnce() {
    if (applying || restarting) return;
    if (disabledReason) return;

    let remoteSha;
    try {
      git(['fetch', DEFAULT_REMOTE, '--prune'], { cwd: repoRoot });
      remoteSha = revParse(repoRoot, `${DEFAULT_REMOTE}/${branch}`);
    } catch (err) {
      log(`[auto-update] fetch failed: ${err.message}`);
      return;
    }
    if (!remoteSha) return;

    const localSha = revParse(repoRoot, 'HEAD');
    if (!localSha) {
      log('[auto-update] cannot resolve local HEAD; skipping');
      return;
    }

    if (localSha === remoteSha) {
      if (startedHead && localSha !== startedHead) {
        // Another process on this machine applied the update while we were
        // running. Restart once so this process also loads the new code.
        restart(localSha, `working tree advanced from ${short(startedHead)} to ${short(localSha)}`);
        return;
      }
      if (lastRemoteSha !== remoteSha) log(`[auto-update] already up to date (${short(remoteSha)})`);
      lastRemoteSha = remoteSha;
      lastSkipSha = null;
      clearFailure(repoRoot);
      return;
    }

    if (remoteSha === lastRemoteSha) return; // already attempted this SHA
    if (isCoolingDown(repoRoot, remoteSha)) {
      log(`[auto-update] ${short(remoteSha)} failed recently; not retrying yet`);
      return;
    }

    if (hasLocalChanges(repoRoot)) {
      if (lastSkipSha !== remoteSha) {
        log('[auto-update] working tree has uncommitted changes; skipping auto-update');
      }
      lastSkipSha = remoteSha;
      return;
    }
    if (!isFastForward(repoRoot, localSha, remoteSha)) {
      if (lastSkipSha !== remoteSha) {
        log(
          `[auto-update] cannot fast-forward ${short(localSha)} to ${short(remoteSha)} ` +
            '(local commits or divergence); skipping auto-update'
        );
      }
      lastSkipSha = remoteSha;
      return;
    }

    lastRemoteSha = remoteSha;
    lastSkipSha = null;
    log(`[auto-update] update available: ${short(localSha)} -> ${short(remoteSha)}`);
    applyUpdate(remoteSha, localSha).catch((err) => {
      // applyUpdate handles its own errors; this is a last-resort guard so an
      // unexpected bug can never become an unhandled rejection.
      log(`[auto-update] unexpected update error: ${err.message}`);
      applying = false;
    });
  }

  function start() {
    if (started) return;
    started = true;
    if (disabledReason) {
      log('[auto-update] not starting (disabled for safety)');
      return;
    }
    log(`[auto-update] enabled: branch="${branch}", remote="${DEFAULT_REMOTE}", interval=${interval}ms`);
    const initialDelay = Math.min(interval, INITIAL_CHECK_DELAY_MS);
    const initial = setTimeout(() => {
      try {
        checkOnce();
      } catch (err) {
        log(`[auto-update] check failed: ${err.message}`);
      }
    }, initialDelay);
    initial.unref();

    timer = setInterval(() => {
      try {
        checkOnce();
      } catch (err) {
        log(`[auto-update] check failed: ${err.message}`);
      }
    }, interval);
    timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    started = false;
  }

  return { start, stop, checkNow: checkOnce };
}

module.exports = { createAutoUpdater };
