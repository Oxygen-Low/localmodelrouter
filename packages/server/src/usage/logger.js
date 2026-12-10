'use strict';

/**
 * Thin wrapper around the store's usage records. Every model access is logged
 * once (on completion or error) with the consuming user, model, host, format,
 * token counts, and timing — this is the "who used what" audit trail.
 */
class UsageLogger {
  constructor(store) {
    this.store = store;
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
}

module.exports = { UsageLogger };
