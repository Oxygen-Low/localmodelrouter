'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_OLLAMA_URL } = require('@lmr/shared');

/**
 * Client configuration, persisted to a local JSON file on disk (the source of
 * truth for the Node process) and mirrored to localStorage by the browser UI.
 */
function configPath() {
  return path.join(os.homedir(), '.localmodelrouter', 'client.json');
}

function defaultConfig() {
  return {
    serverIp: null,
    serverPort: null, // null => default
    hostIp: null, // auto-detected if null
    ollamaUrl: DEFAULT_OLLAMA_URL,
    unslothUrl: null,
    unslothApiKey: null,
    apiKey: null, // server token, from sign-in
    hostedModels: [], // [{ model, backend, backendUrl }] persisted across restarts
  };
}

function loadConfig() {
  const file = configPath();
  const base = defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...base, ...parsed };
  } catch {
    return base;
  }
}

function saveConfig(cfg) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
}

/**
 * Detect a non-internal IPv4 address on this machine for the host backend.
 * Falls back to 127.0.0.1 if none found.
 */
function detectLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return '127.0.0.1';
}

/**
 * Generate a stable, unique identity for this client node. The same nodeId is
 * reused across reconfigurations so a node UPDATES its host registration on the
 * server instead of accumulating a new stale record each time it reconnects.
 */
function generateNodeId() {
  return `node_${crypto.randomBytes(8).toString('hex')}`;
}

module.exports = { loadConfig, saveConfig, configPath, defaultConfig, detectLocalIp, generateNodeId };
