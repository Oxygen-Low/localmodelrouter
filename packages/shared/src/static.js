'use strict';

const path = require('path');

/**
 * Serve a file from a static directory, rejecting path traversal.
 *
 * Express decodes `*` params, so `/static/..%2f..%2fpackage.json` would
 * otherwise resolve outside the static directory. Returns false when the
 * requested path is invalid; otherwise starts sending the file and returns
 * true (send errors are reported through the callback).
 *
 * @param {import('express').Response} res
 * @param {string} rootDir absolute static directory
 * @param {string} requested relative path from the URL
 * @param {string} fallback file to use when `requested` is empty
 * @returns {boolean}
 */
function sendStaticFile(res, rootDir, requested, fallback) {
  const rel = requested || fallback;
  if (!rel) return false;
  const root = path.resolve(rootDir);
  const file = path.resolve(root, rel);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  res.sendFile(file, (err) => {
    if (!err) return;
    if (!res.headersSent) res.status(404).end();
  });
  return true;
}

module.exports = { sendStaticFile };
