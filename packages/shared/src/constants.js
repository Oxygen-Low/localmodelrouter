'use strict';

// Shared constants for the Local Model Router.

// Default ports / URLs.
const DEFAULT_SERVER_PORT = 8080;
const DEFAULT_CLIENT_PORT = 8090;
const DEFAULT_OLLAMA_URL = 'http://localhost:11434';

// Backend types a host can advertise.
const BACKEND_OLLAMA = 'ollama';
const BACKEND_UNSLOTH = 'unsloth';
const BACKEND_OPENAI = 'openai';
const BACKEND_CUSTOM = 'custom';
const BACKENDS = [BACKEND_OLLAMA, BACKEND_UNSLOTH, BACKEND_OPENAI, BACKEND_CUSTOM];

// Host contract endpoint (server -> host) and auth header name.
const HOST_BACKEND_PATH = '/lmr/host';
const AUTH_HEADER = 'Authorization';
const BEARER_PREFIX = 'Bearer ';

// API token format prefix, so tokens are easy to recognize in logs/UI.
const TOKEN_PREFIX = 'lmr_';

// Health / connectivity.
const REACHABILITY_TIMEOUT_MS = 3000;
const REACHABILITY_INTERVAL_MS = 30000;

// Unsloth autodetect candidate ports. Unsloth Desktop/Studio listens on
// 8888 by default (UNSLOTH_DESKTOP_PORT can override it) and, when the port
// is busy, tries the next 20 ports in order.
const UNSLOTH_DEFAULT_PORT = 8888;
const UNSLOTH_CANDIDATE_PORTS = [
  ...Array.from({ length: 21 }, (_, i) => UNSLOTH_DEFAULT_PORT + i),
  8000,
  8001,
  5000,
  1234,
  3000,
];
const UNSLOTH_PROBE_TIMEOUT_MS = 1500;
const OPENAI_COMPAT_PROBE_TIMEOUT_MS = 3000;

module.exports = {
  DEFAULT_SERVER_PORT,
  DEFAULT_CLIENT_PORT,
  DEFAULT_OLLAMA_URL,
  BACKEND_OLLAMA,
  BACKEND_UNSLOTH,
  BACKEND_OPENAI,
  BACKEND_CUSTOM,
  BACKENDS,
  HOST_BACKEND_PATH,
  AUTH_HEADER,
  BEARER_PREFIX,
  TOKEN_PREFIX,
  REACHABILITY_TIMEOUT_MS,
  REACHABILITY_INTERVAL_MS,
  UNSLOTH_DEFAULT_PORT,
  UNSLOTH_CANDIDATE_PORTS,
  UNSLOTH_PROBE_TIMEOUT_MS,
  OPENAI_COMPAT_PROBE_TIMEOUT_MS,
};
