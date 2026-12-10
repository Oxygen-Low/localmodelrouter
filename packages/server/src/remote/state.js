'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Persisted Remote Access settings, stored as <data dir>/remote.json.
 *
 * `enabled` keeps the setting across restarts and auto-updates.
 * `publicUrl` is the fixed hostname of a named tunnel (from REMOTE_PUBLIC_URL).
 * `quickUrl` is the hostname a quick tunnel is currently using; `previousUrl`
 * keeps the one it replaced so the dashboard can flag a changed URL.
 *
 * Deliberately a plain synchronous write: the file holds a few small fields and
 * a crash mid-write falls back to the "disabled" default, which is the safe
 * state.
 */
function createRemoteState(dataDir) {
  const file = path.join(dataDir, 'remote.json');
  const defaults = { enabled: false, publicUrl: '', quickUrl: '', previousUrl: '' };
  let current = { ...defaults };

  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      current = {
        enabled: parsed.enabled === true,
        publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : '',
        quickUrl: typeof parsed.quickUrl === 'string' ? parsed.quickUrl : '',
        previousUrl: typeof parsed.previousUrl === 'string' ? parsed.previousUrl : '',
      };
    }
  } catch {
    /* no state file yet */
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
    } catch (err) {
      console.error(`[remote] failed to save state: ${err.message}`);
    }
  }

  return {
    get: () => ({ ...current }),
    set(patch) {
      current = { ...current, ...patch };
      save();
      return { ...current };
    },
  };
}

module.exports = { createRemoteState };
