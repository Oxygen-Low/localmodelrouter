'use strict';

// Model modalities: what a hosted model produces.
//
// Every model a client advertises carries a modality. Chat is the default and
// the only one that streams token deltas; image, audio, and video requests are
// proxied to the host unchanged and the host's response is passed back as-is
// (JSON, or raw media bytes).
const MODALITY_CHAT = 'chat';
const MODALITY_IMAGE = 'image';
const MODALITY_AUDIO = 'audio';
const MODALITY_VIDEO = 'video';
const MODALITIES = [MODALITY_CHAT, MODALITY_IMAGE, MODALITY_AUDIO, MODALITY_VIDEO];

// Canonical OpenAI-style generation path per media modality. Hosts that front
// an OpenAI-compatible inference server receive the request on this path.
const MEDIA_PATHS = {
  [MODALITY_IMAGE]: '/v1/images/generations',
  [MODALITY_AUDIO]: '/v1/audio/speech',
  [MODALITY_VIDEO]: '/v1/videos/generations',
};

// Header the router uses to tell a host backend which modality it is asking
// for, so the request body stays exactly what the caller sent.
const MODALITY_HEADER = 'X-LMR-Modality';

/** Coerce anything to a known modality; unknown/missing means chat. */
function normalizeModality(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return MODALITIES.includes(v) ? v : MODALITY_CHAT;
}

function isMediaModality(value) {
  return normalizeModality(value) !== MODALITY_CHAT;
}

/**
 * Normalize an advertised model entry ({ model, backend, backendUrl, modality }).
 * Entries from older clients have no modality and are chat models. Returns
 * null for entries that cannot identify a model.
 */
function normalizeModelEntry(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.model !== 'string') return null;
  return { ...entry, modality: normalizeModality(entry.modality) };
}

module.exports = {
  MODALITY_CHAT,
  MODALITY_IMAGE,
  MODALITY_AUDIO,
  MODALITY_VIDEO,
  MODALITIES,
  MEDIA_PATHS,
  MODALITY_HEADER,
  normalizeModality,
  isMediaModality,
  normalizeModelEntry,
};
