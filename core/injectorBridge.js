'use strict';

/**
 * Bridge to the native injector addon.
 *
 * Loads `onyx_core.node` from exactly one resolved location. The old design
 * probed three paths in a try/catch chain and silently fell back to `null`,
 * which is why attach failures surfaced as "nothing happens". Here a missing
 * addon is a reported state, never a silent null.
 */

let addon = null;
let loadError = null;
let loadAttempted = false;

function resolveAddonPath() {
  // eslint-disable-next-line global-require
  const path = require('path');
  // eslint-disable-next-line global-require
  const fs = require('fs');
  let base = path.join(__dirname, '..', 'native', 'build', 'Release');
  try {
    // eslint-disable-next-line global-require
    const { app } = require('electron');
    if (app && app.isPackaged) {
      base = path.join(process.resourcesPath, 'native');
    }
  } catch (_) {}
  const candidate = path.join(base, 'onyx_core.node');
  return fs.existsSync(candidate) ? candidate : null;
}

function load() {
  if (loadAttempted) return addon;
  loadAttempted = true;
  if (process.platform !== 'win32') {
    loadError = 'native core requires Windows';
    return null;
  }
  const addonPath = resolveAddonPath();
  if (!addonPath) {
    loadError = 'onyx_core.node not found (run the native build)';
    return null;
  }
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    addon = require(addonPath);
    if (!addon || typeof addon.initialize !== 'function') {
      loadError = 'addon loaded but exports no initialize()';
      addon = null;
    }
  } catch (err) {
    loadError = err && err.message ? err.message : String(err);
    addon = null;
  }
  return addon;
}

function unavailable() {
  return Promise.resolve({ ok: false, error: 'invalid_module', reason: loadError });
}

const injector = {
  async initialize({ dllPath } = {}) {
    const a = load();
    if (!a) return { ok: false, error: 'invalid_module', reason: loadError };
    try {
      const info = a.initialize(String(dllPath || ''));
      return { ok: true, ...(info || {}) };
    } catch (err) {
      return { ok: false, error: 'init_failed', reason: err.message };
    }
  },

  async listTargets() {
    const a = load();
    if (!a) return [];
    try {
      return a.listTargets() || [];
    } catch (_) {
      return [];
    }
  },

  async inject({ pid, pipe, bootstrap }) {
    const a = load();
    if (!a) return unavailable();
    try {
      return a.inject(pid, pipe, bootstrap) || { ok: false, error: 'inject_failed' };
    } catch (err) {
      return { ok: false, error: 'inject_failed', reason: err.message };
    }
  },

  async terminate(pid) {
    const a = load();
    if (!a) return unavailable();
    try {
      return a.terminate(pid) || { ok: false };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  },

  async setSetting(key, value) {
    const a = load();
    if (!a || typeof a.setSetting !== 'function') return;
    a.setSetting(String(key), !!value);
  },

  async shutdown() {
    const a = load();
    if (a && typeof a.shutdown === 'function') a.shutdown();
  },

  status() {
    return { loaded: !!addon, error: loadError };
  },
};

module.exports = { injector, resolveAddonPath, load };
