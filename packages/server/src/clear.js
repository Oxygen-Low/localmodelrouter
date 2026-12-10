'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { DEFAULT_SERVER_PORT } = require('@lmr/shared');
const { resolveDataDir } = require('./config');

/**
 * Factory reset for the server.
 *
 * Everything the server persists lives in the data dir (accounts, hosts,
 * usage, session secret, signup key) plus the auto-update log/state in the
 * repo's .localmodelrouter/. This script removes all of it so the next
 * `npm run server` behaves like a first run. The data dir is deleted as a
 * whole (instead of a file list) so temp files and future state can't be
 * missed; the server recreates it on startup.
 */

const UPDATE_STATE_FILES = ['update-state.json', 'auto-update.log', 'restart.log'];

const HELP = `Factory-reset the server: deletes accounts, registered hosts, usage
logs, the session secret, the signup key, and auto-update state.

Usage: npm run clear:server -- [confirm] [preview] [ignore-running]
       (or: node packages/server/src/clear.js [--confirm] [--preview] [--ignore-running])

  confirm          skip the interactive confirmation
  preview          show what would be deleted, delete nothing
  ignore-running   proceed even if a server answers on the health port
  help             show this help

npm 11 treats dashed arguments after "--" as its own config, so with npm
pass bare words. The --confirm/--preview/--ignore-running (and --yes/-y,
--dry-run, --force) forms work when invoking the script with node directly.

The data dir is LMR_DATA_DIR or ~/.localmodelrouter/data. PORT is honored
when checking whether the server is still running.`;

// ---- safety --------------------------------------------------------------

function repoRoot() {
  // this file: <repo>/packages/server/src/clear.js
  return path.resolve(__dirname, '..', '..', '..');
}

/** Case-insensitive on Windows, exact elsewhere. */
function normalizePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True if `ancestor` is `target` itself or one of its parents. */
function isSameOrAncestor(ancestor, target) {
  const a = normalizePath(ancestor);
  const t = normalizePath(target);
  return t === a || t.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/**
 * Refuse data dirs whose deletion would take out far more than server state:
 * a filesystem root, the home dir (or one of its parents), the repo root (or
 * one of its parents), a non-directory, or a symlink/junction (deleting
 * through it could wipe an unrelated target).
 */
function assertSafeDataDir(dataDir) {
  const resolved = path.resolve(dataDir);
  const root = path.parse(resolved).root;
  if (!dataDir || resolved === root) {
    throw new Error(`${resolved} is a filesystem root`);
  }

  let stat = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    // doesn't exist yet - fine, nothing to delete
  }
  if (stat && stat.isSymbolicLink()) {
    throw new Error(`${resolved} is a symlink or junction; point LMR_DATA_DIR at the real directory`);
  }
  if (stat && !stat.isDirectory()) {
    throw new Error(`${resolved} is not a directory`);
  }

  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    // not created yet: the resolved path is what would be deleted
  }

  const home = os.homedir();
  const repo = repoRoot();
  if (isSameOrAncestor(real, home)) {
    throw new Error(`${real} is the home directory or a parent of it`);
  }
  if (isSameOrAncestor(real, repo)) {
    throw new Error(`${real} is the repository root or a parent of it`);
  }
}

// ---- inventory / deletion ------------------------------------------------

/** List the data dir's contents (name + size for files) without changing anything. */
function inspectDataDir(dataDir) {
  const resolved = path.resolve(dataDir);
  const entries = [];
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { dataDir: resolved, exists: false, isFile: false, entries };
  }
  if (!stat.isDirectory()) {
    return { dataDir: resolved, exists: true, isFile: true, entries };
  }
  for (const name of fs.readdirSync(resolved)) {
    let size = null;
    try {
      const s = fs.statSync(path.join(resolved, name));
      if (s.isFile()) size = s.size;
    } catch {
      /* raced with a write; size is cosmetic */
    }
    entries.push({ name, size });
  }
  return { dataDir: resolved, exists: true, isFile: false, entries };
}

/**
 * Delete the whole data dir. Returns what was found/removed. `maxRetries`
 * handles transient Windows locks (the store opens files briefly per write).
 */
function clearServerData({ dataDir, dryRun = false }) {
  const inventory = inspectDataDir(dataDir);
  if (!dryRun && inventory.exists) {
    fs.rmSync(inventory.dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  return { ...inventory, removed: inventory.exists && !dryRun };
}

/**
 * Remove auto-update failure memory and its log. Skipped entirely while an
 * update is in progress (updates.lock exists), since that machinery owns the
 * files right now.
 */
function clearUpdateState(root, { dryRun = false } = {}) {
  const dir = path.join(root, '.localmodelrouter');
  const lock = path.join(dir, 'updates.lock');
  const removed = [];
  if (fs.existsSync(lock)) {
    return { dir, removed, skipped: 'an update is in progress (updates.lock present)' };
  }
  for (const name of UPDATE_STATE_FILES) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    removed.push(name);
    if (!dryRun) fs.rmSync(file, { force: true });
  }
  if (!dryRun && removed.length) {
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      /* best effort */
    }
  }
  return { dir, removed, skipped: null };
}

// ---- running-server check ------------------------------------------------

/** True if the router health endpoint answers on localhost:port. */
async function isServerRunning(port, timeoutMs = 1000) {
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal });
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return !!(body && body.status === 'ok');
  } catch {
    return false;
  }
}

// ---- CLI -----------------------------------------------------------------

function parseArgs(argv) {
  const flags = { confirm: false, preview: false, ignoreRunning: false, help: false };
  for (const arg of argv) {
    if (arg === '--confirm' || arg === 'confirm' || arg === '--yes' || arg === '-y') flags.confirm = true;
    else if (arg === '--preview' || arg === 'preview' || arg === '--dry-run') flags.preview = true;
    else if (arg === '--ignore-running' || arg === 'ignore-running' || arg === '--force') flags.ignoreRunning = true;
    else if (arg === '--help' || arg === '-h' || arg === 'help') flags.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return flags;
}

function askYes(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'yes');
    });
  });
}

/**
 * Entry point. `deps` exists so tests can run the CLI without a live server,
 * a TTY prompt, or the real repo:
 *   { isServerRunning, repoRoot, isTTY, confirm }
 */
async function runCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const checkRunning = deps.isServerRunning || isServerRunning;
  const root = deps.repoRoot || repoRoot();
  const isTTY = deps.isTTY !== undefined ? deps.isTTY : !!(process.stdin && process.stdin.isTTY);
  const confirm = deps.confirm || askYes;

  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    console.error(`[clear] ${err.message}`);
    console.error(HELP);
    return 1;
  }
  if (flags.help) {
    console.log(HELP);
    return 0;
  }

  const dataDir = resolveDataDir(env);
  try {
    assertSafeDataDir(dataDir);
  } catch (err) {
    console.error(`[clear] refusing to reset: ${err.message}`);
    return 1;
  }

  const port = parseInt(env.PORT, 10) || DEFAULT_SERVER_PORT;
  if (!flags.ignoreRunning && (await checkRunning(port))) {
    console.error(`[clear] a server is answering on http://127.0.0.1:${port}.`);
    console.error('[clear] it keeps state in memory and would rewrite the files, so stop it first');
    console.error('[clear] (or pass --force if you know it is a different process).');
    return 1;
  }

  const inventory = inspectDataDir(dataDir);
  console.log(`[clear] server data dir: ${inventory.dataDir}`);
  if (!inventory.exists) console.log('[clear]   (does not exist - nothing to clear)');
  else if (inventory.entries.length === 0) console.log('[clear]   (empty)');
  else {
    for (const entry of inventory.entries) {
      console.log(`[clear]   - ${entry.name}${entry.size != null ? ` (${entry.size} bytes)` : ''}`);
    }
  }

  const updatePlan = clearUpdateState(root, { dryRun: true });
  if (updatePlan.removed.length) {
    console.log(`[clear] auto-update state in ${updatePlan.dir}: ${updatePlan.removed.join(', ')}`);
  }
  if (updatePlan.skipped) {
    console.log(`[clear] auto-update state skipped: ${updatePlan.skipped}`);
  }

  if (flags.preview) {
    console.log('[clear] preview: nothing was deleted');
    return 0;
  }

  if (!flags.confirm) {
    if (!isTTY) {
      console.error('[clear] stdin is not a TTY; re-run with --confirm to skip the prompt');
      return 1;
    }
    const ok = await confirm('Type "yes" to factory-reset the server: ');
    if (!ok) {
      console.log('[clear] aborted');
      return 1;
    }
  }

  try {
    clearServerData({ dataDir });
    clearUpdateState(root);
  } catch (err) {
    console.error(`[clear] failed: ${err.message}`);
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      console.error('[clear] a file is locked - is the server still running?');
    }
    return 1;
  }

  console.log('[clear] done. Next: npm run server (a new signup key will be printed).');
  return 0;
}

if (require.main === module) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`[clear] unexpected error: ${err && err.stack ? err.stack : err}`);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  assertSafeDataDir,
  clearServerData,
  clearUpdateState,
  inspectDataDir,
  isServerRunning,
  parseArgs,
  repoRoot,
  runCli,
};
