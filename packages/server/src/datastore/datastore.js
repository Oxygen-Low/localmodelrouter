'use strict';

const { JSONStore } = require('./store-json');

/**
 * DataStore interface + factory.
 *
 * The rest of the server depends only on this interface (the methods listed
 * below), so a different backend could be dropped in by changing this file.
 */
function createDataStore(dataDir, { heartbeatTTL = 45000 } = {}) {
  const store = new JSONStore(dataDir);
  store.heartbeatTTL = heartbeatTTL;
  return store;
}

module.exports = { createDataStore };
