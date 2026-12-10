'use strict';

const crypto = require('crypto');

/**
 * Thin wrapper around the store's usage records. Every model access is logged
 * once (on completion or error) with the consuming user, model, host, format,
 * token counts, and timing. This is the "who used what" audit trail.
 *
 * While a request is in flight (the model is generating) it is additionally
 * tracked in an in-memory set so the dashboard can show "active requests" with
 * a live spinner. These are transient: `end()` drops the record and the
 * completed request is written to the audit trail by `logUsage()`.
 */
class UsageLogger {
  constructor(store) {
    this.store = store;
    this.active = new Map(); // id -> active request record (in-memory only)
    this._activeSeq = 0;
  }

  log(entry) {
    return this.store.logUsage({
      timestamp: new Date().toISOString(),
      ...entry,
    });
  }

  list(filters = {}, limit) {
    // listUsage takes a single options object; passing limit separately used
    // to be silently ignored, so the dashboard always got 200 rows.
    return this.store.listUsage({
      ...filters,
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    });
  }
  // ---- in-flight ("active") requests ------------------------------------

  /**
   * Register a request that has begun forwarding to a host. Returns the id the
   * caller must pass to `end()`. The record is in-memory only.
   *
   * @param {object} entry { username, model, host, format, usage, stream }
   * @returns {string} the request id
   */
  begin(entry) {
    const seq = this._activeSeq;
    this._activeSeq++;
    const id = `act_${Date.now()}_${seq}_${crypto.randomBytes(3).toString('hex')}`;
    this.active.set(id, {
      id,
      seq,
      username: entry.username,
      model: entry.model,
      host: entry.host,
      format: entry.format,
      usage: entry.usage,
      stream: !!entry.stream,
      startedAt: Date.now(),
    });
    return id;
  }

  /** Remove a request from the active set. Safe to call more than once. */
  end(id) {
    this.active.delete(id);
  }

  /**
   * Active requests, newest first, serialized for the dashboard. Each entry:
   * { id, username, model, host, format, usage, stream, startedAt (ISO) }.
   */
  listActive() {
    return [...this.active.values()]
      // Newest first: by start time, breaking same-millisecond ties by the
      // order the requests began (the seq counter), so the most recent one
      // wins even when Date.now() resolution collides.
      .sort((a, b) => b.startedAt - a.startedAt || b.seq - a.seq)
      .map((r) => ({
        id: r.id,
        username: r.username,
        model: r.model,
        host: r.host,
        format: r.format,
        usage: r.usage,
        stream: r.stream,
        startedAt: new Date(r.startedAt).toISOString(),
      }));
  }
}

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

module.exports = { UsageLogger, NullUsageLogger };
