'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Cap on how many usage records are held in memory and returned/queried. Kept
// small so the "who used what" trail never grows without bound.
const USAGE_LOG_LIMIT = 10;

/**
 * JSON-file-backed DataStore.
 *
 * Holds everything (users, hosts, usage) in memory and persists on every
 * mutation. Reads never hit disk. Storage is pluggable behind this class, so
 * a later swap to SQLite only touches this file.
 *
 * Windows caveat: `fs.rename` over an existing file can throw EPERM/EBUSY.
 * We write to a unique temp file then rename; on failure we remove the target
 * and retry once.
 */
class JSONStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });

    this.users = {}; // username -> user
    this.tokenIndex = new Map(); // tokenHash -> username
    this.remoteTokenIndex = new Map(); // remoteKeyHash -> username
    this.hosts = {}; // nodeId -> host
    this.usage = []; // in-memory ring of usage entries
    this.usageRingSize = USAGE_LOG_LIMIT;
    // Lifetime per-account counters. Kept outside the size-capped usage ring so
    // "total requests / tokens" survives trimming and restarts.
    this.userTotals = {}; // username -> { requests, inputTokens, outputTokens }

    this.usersFile = path.join(dataDir, 'users.json');
    this.hostsFile = path.join(dataDir, 'hosts.json');
    this.usageFile = path.join(dataDir, 'usage.jsonl');
    this.userTotalsFile = path.join(dataDir, 'user-totals.json');

    this._load();
  }

  // ---- persistence -------------------------------------------------------

  _load() {
    this.users = this._readJSON(this.usersFile, {});
    this.hosts = this._readJSON(this.hostsFile, {});
    this.userTotals = this._readJSON(this.userTotalsFile, {});
    this.usage = [];
    this.tokenIndex = new Map();
    this.remoteTokenIndex = new Map();

    for (const user of Object.values(this.users)) {
      if (user.tokenHash) this.tokenIndex.set(user.tokenHash, user.username);
      if (user.remoteKeyHash) this.remoteTokenIndex.set(user.remoteKeyHash, user.username);
    }

    // Load prior usage log if present. Capped to the in-memory ring size so
    // an unbounded append-only file can't load the entire history into memory
    // on restart. Records are deduped by id (keeping the last occurrence) to
    // self-heal any duplicates left behind by the pre-fix _persist() re-append.
    try {
      const raw = fs.readFileSync(this.usageFile, 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim());
      const recent = lines.slice(-this.usageRingSize);
      const seen = new Set();
      for (const line of recent) {
        try {
          const rec = JSON.parse(line);
          if (rec && typeof rec.id === 'string') {
            if (seen.has(rec.id)) continue;
            seen.add(rec.id);
          }
          this.usage.push(rec);
        } catch {
          /* skip malformed lines */
        }
      }
    } catch {
      /* no usage file yet */
    }
  }

  _readJSON(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  _writeJSON(file, value) {
    this._atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
  }

  _atomicWrite(file, contents) {
    try {
      const tmp = path.join(
        this.dataDir,
        `${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
      );
      fs.writeFileSync(tmp, contents);
      try {
        fs.renameSync(tmp, file);
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EEXIST')) {
          fs.rmSync(file, { force: true });
          fs.renameSync(tmp, file);
        } else {
          throw err;
        }
      }
    } catch (err) {
      // Best-effort: keep in-memory state consistent even if disk write fails.
      console.error(`[store] failed to write ${file}: ${err.message}`);
    }
  }

  _persist() {
    this._writeJSON(this.usersFile, this.users);
    this._writeJSON(this.hostsFile, this.hosts);
    // Usage is intentionally NOT persisted here: it is append-only and each
    // record is written once by logUsage(). Re-appending the whole in-memory
    // array here would duplicate every record on each unrelated mutation
    // (heartbeat, host update, signup), since _persist() fires on every change.
  }

  // ---- users / tokens ----------------------------------------------------

  createUser({ username, passwordHash = null }) {
    if (this.users[username]) {
      const err = new Error('username already taken');
      err.statusCode = 409;
      throw err;
    }
    const token = this._mintToken();
    const user = {
      id: crypto.randomUUID(),
      username,
      passwordHash,
      tokenHash: this._hashToken(token),
      createdAt: new Date().toISOString(),
    };
    this.users[username] = user;
    this.tokenIndex.set(user.tokenHash, username);
    if (!this.userTotals[username]) {
      this.userTotals[username] = { requests: 0, inputTokens: 0, outputTokens: 0 };
      this._writeJSON(this.userTotalsFile, this.userTotals);
    }
    this._persist();
    return { username, token };
  }

  getUserByToken(token) {
    if (!token) return null;
    const username = this.tokenIndex.get(this._hashToken(token));
    if (!username) return null;
    return this.users[username];
  }

  getUserByUsername(username) {
    return this.users[username] || null;
  }

  resetToken(username) {
    const user = this.users[username];
    if (!user) return null;
    const token = this._mintToken();
    this.tokenIndex.delete(user.tokenHash);
    user.tokenHash = this._hashToken(token);
    // Keep the lookup index in sync with the new hash; without this the new
    // token would never authenticate (and the old one is already revoked).
    this.tokenIndex.set(user.tokenHash, user.username);
    this._persist();
    return { username, token };
  }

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

  _mintToken() {
    return `lmr_${crypto.randomBytes(24).toString('base64url')}`;
  }

  _hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  // ---- hosts / registry --------------------------------------------------

  upsertHost(node) {
    const existing = this.hosts[node.nodeId];
    const host = {
      id: existing ? existing.id : crypto.randomUUID(),
      nodeId: node.nodeId,
      username: node.username || (existing && existing.username) || null,
      host: node.host,
      port: node.port,
      token: node.token,
      models: Array.isArray(node.models) ? node.models : [],
      lastHeartbeat: new Date().toISOString(),
      status: 'online',
      registeredAt: existing ? existing.registeredAt : new Date().toISOString(),
    };
    this.hosts[node.nodeId] = host;
    this._persist();
    return host;
  }

  heartbeatHost(nodeId, { models, token } = {}) {
    const host = this.hosts[nodeId];
    if (!host) return null;
    host.lastHeartbeat = new Date().toISOString();
    if (Array.isArray(models)) host.models = models;
    // The heartbeat is authenticated with the node's current token; store it
    // so a token reset heals the registration instead of leaving the server
    // forwarding with a revoked one.
    if (typeof token === 'string' && token) host.token = token;
    host.status = 'online';
    this._persist();
    return host;
  }

  deactivateHost(nodeId) {
    const host = this.hosts[nodeId];
    if (!host) return null;
    host.status = 'offline';
    this._persist();
    return host;
  }

  deleteHost(nodeId) {
    delete this.hosts[nodeId];
    this._persist();
  }

  _now() {
    return Date.now();
  }

  _isOnline(host, ttlMs) {
    // An explicitly deactivated host (e.g. after a rejected token) stays
    // offline until its next heartbeat marks it online again.
    if (host.status === 'offline') return false;
    const last = Date.parse(host.lastHeartbeat) || 0;
    return this._now() - last < ttlMs;
  }

  listHosts({ onlineOnly = false } = {}) {
    const ttl = this.heartbeatTTL;
    return Object.values(this.hosts)
      .map((h) => ({
        ...h,
        status: this._isOnline(h, ttl) ? 'online' : 'offline',
        lastSeen: h.lastHeartbeat,
      }))
      .filter((h) => !onlineOnly || h.status === 'online');
  }

  getHost(nodeId) {
    const h = this.hosts[nodeId];
    if (!h) return null;
    return { ...h, status: this._isOnline(h, this.heartbeatTTL) ? 'online' : 'offline' };
  }

  pruneStale(maxSilenceMs) {
    let removed = 0;
    for (const [nodeId, host] of Object.entries(this.hosts)) {
      const last = Date.parse(host.lastHeartbeat) || 0;
      if (this._now() - last > maxSilenceMs) {
        delete this.hosts[nodeId];
        removed++;
      }
    }
    if (removed) this._persist();
    return removed;
  }

  // ---- usage -------------------------------------------------------------

  logUsage(entry) {
    const record = {
      id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this._addUserTotals(record);
    let trimmed = false;
    this.usage.push(record);
    if (this.usage.length > this.usageRingSize) {
      this.usage.splice(0, this.usage.length - this.usageRingSize);
      trimmed = true;
    }
    // Persist at most USAGE_LOG_LIMIT records so neither the in-memory ring nor
    // the on-disk log grows without bound. While under the cap we append just the
    // new line (append-only). Once we hit the cap we rewrite the file from the
    // already-trimmed in-memory ring, keeping disk and memory in lockstep.
    try {
      if (trimmed) {
        this._writeUsageFile();
      } else {
        fs.appendFileSync(this.usageFile, JSON.stringify(record) + '\n');
      }
    } catch (err) {
      console.error(`[store] failed to persist usage: ${err.message}`);
    }
    return record;
  }

  // Overwrite usage.jsonl with the current (already size-capped) in-memory ring,
  // one JSON record per line. Uses the atomic temp+rename write like the other
  // store files so a crash mid-write can't leave a truncated log behind.
  _writeUsageFile() {
    this._atomicWrite(
      this.usageFile,
      this.usage.map((r) => JSON.stringify(r)).join('\n') + '\n'
    );
  }

  // Fold one usage record into the account's lifetime counters. The usage ring
  // is size-capped, so totals are accumulated here instead of derived from
  // `this.usage` (which would silently drop older requests).
  _addUserTotals(record) {
    const username = record && record.username;
    if (!username) return;
    if (!this.userTotals[username]) {
      this.userTotals[username] = { requests: 0, inputTokens: 0, outputTokens: 0 };
    }
    const totals = this.userTotals[username];
    totals.requests += 1;
    totals.inputTokens += Number(record.input_tokens) || 0;
    // `size` holds completion tokens for chat, but produced bytes for media
    // generations; those bytes must not be counted as generated tokens.
    if (!record.modality) totals.outputTokens += Number(record.size) || 0;
    this._writeJSON(this.userTotalsFile, this.userTotals);
  }

  // Every created account with its lifetime totals, for the dashboard Users tab.
  listUsers() {
    return Object.values(this.users)
      .map((user) => {
        const totals = this.userTotals[user.username] || {};
        return {
          username: user.username,
          createdAt: user.createdAt || null,
          hasRemoteKey: !!user.remoteKeyHash,
          requests: totals.requests || 0,
          inputTokens: totals.inputTokens || 0,
          outputTokens: totals.outputTokens || 0,
        };
      })
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  listUsage({ model, host, username, limit = USAGE_LOG_LIMIT } = {}) {
    let rows = this.usage;
    if (model) rows = rows.filter((r) => r.model === model);
    if (host) rows = rows.filter((r) => r.host === host);
    if (username) rows = rows.filter((r) => r.username === username);
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : USAGE_LOG_LIMIT;
    // Newest first: the dashboard lists recent activity at the top, and the
    // in-memory `usage` array is append-ordered, so the most recent records
    // are at the end. Slice the newest `n`, then reverse them.
    return rows.slice(-n).reverse();
  }
}

module.exports = { JSONStore, USAGE_LOG_LIMIT };
