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
    openaiApiKey: null, // optional key for OpenAI-compatible media backends
    apiKey: null, // server token, from sign-in
    customBackends: [], // [{ url, name, apiKey }] client-only; never sent to the router
    hostedModels: [], // [{ model, backend, backendUrl, modality }] persisted across restarts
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

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

function sameSubnet(address, netmask, peer) {
  const a = ipv4ToInt(address);
  const m = ipv4ToInt(netmask);
  const p = ipv4ToInt(peer);
  if (a === null || m === null || p === null) return false;
  return (a & m) === (p & m);
}

// Interface names that are usually virtual adapters. Only used as a
// tie-breaker when the router's subnet is unknown.
const VIRTUAL_IFACE_RE = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|ZeroTier|Tailscale|OpenVPN|WireGuard|TAP|TUN|Bluetooth|Loopback|docker|veth|br-/i;

function localIpv4s(interfaces = os.networkInterfaces()) {
  const result = [];
  for (const name of Object.keys(interfaces)) {
    for (const ni of interfaces[name] || []) {
      if ((ni.family !== 'IPv4' && ni.family !== 4) || ni.internal) continue;
      result.push({ address: ni.address, netmask: ni.netmask, name });
    }
  }
  return result;
}

/**
 * The local IPv4 address that shares a subnet with `peer` (the router), or
 * null when none does. Used to advertise a host address the router can
 * actually reach on machines that have several adapters.
 */
function localAddressFor(peer, interfaces) {
  const match = localIpv4s(interfaces).find((c) => sameSubnet(c.address, c.netmask, peer));
  return match ? match.address : null;
}

/**
 * Detect a non-internal IPv4 address on this machine for the host backend.
 * When `peer` (the router address) is known, prefer the interface on its
 * subnet; otherwise prefer a physical adapter over virtual ones. Falls back
 * to 127.0.0.1 if none found.
 */
function detectLocalIp(peer, interfaces) {
  if (peer) {
    const match = localAddressFor(peer, interfaces);
    if (match) return match;
  }
  const candidates = localIpv4s(interfaces);
  // Deprioritize link-local (169.254.x) addresses: they only work on the
  // same link, but they beat having no address at all.
  const usable = candidates.filter((c) => !c.address.startsWith('169.254.'));
  const pool = usable.length ? usable : candidates;
  const preferred = pool.find((c) => !VIRTUAL_IFACE_RE.test(c.name)) || pool[0];
  return preferred ? preferred.address : '127.0.0.1';
}

/**
 * Generate a stable, unique identity for this client node. The same nodeId is
 * reused across reconfigurations so a node UPDATES its host registration on the
 * server instead of accumulating a new stale record each time it reconnects.
 */
function generateNodeId() {
  return `node_${crypto.randomBytes(8).toString('hex')}`;
}

module.exports = { loadConfig, saveConfig, configPath, defaultConfig, detectLocalIp, localAddressFor, generateNodeId };
