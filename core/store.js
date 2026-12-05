'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Durable state for oNyX: workspace tabs, saved scripts, settings, and client
 * checkpoints. Writes are atomic (tmp + rename) and reads never throw — a
 * corrupt file yields the previous good copy, not a crash on startup.
 */

function defaultRoot() {
  const local = process.env.LOCALAPPDATA || path.join(process.cwd(), '.onyx');
  return path.join(local, 'oNyX');
}

class Store {
  constructor({ root = defaultRoot(), schemaVersion = 1 } = {}) {
    this.root = root;
    this.schemaVersion = schemaVersion;
    this.dirs = {
      root,
      workspace: path.join(root, 'workspace'),
      scripts: path.join(root, 'scripts'),
      clients: path.join(root, 'clients'),
      cache: path.join(root, 'cache'),
      logs: path.join(root, 'logs'),
    };
    this.ready = false;
  }

  init() {
    for (const dir of Object.values(this.dirs)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.ready = true;
    this.#pruneCache();
    return this;
  }

  #file(name) {
    return path.join(this.dirs.root, `${name}.json`);
  }

  read(name, fallback) {
    const file = this.#file(name);
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.schemaVersion > this.schemaVersion) {
        return fallback; // written by a newer build; don't guess at it
      }
      return parsed && 'data' in parsed ? parsed.data : fallback;
    } catch (_) {
      try {
        return JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).data;
      } catch (_) {
        return fallback;
      }
    }
  }

  write(name, data) {
    const file = this.#file(name);
    const tmp = `${file}.tmp`;
    const body = JSON.stringify({ schemaVersion: this.schemaVersion, at: Date.now(), data });
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch (_) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (_) {}
      return false;
    }
  }

  /** Content-addressed script cache. Key is the sha256 of the source. */
  cacheScript(source) {
    const hash = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
    const file = path.join(this.dirs.cache, `${hash}.luau`);
    try {
      if (!fs.existsSync(file)) fs.writeFileSync(file, source, 'utf8');
    } catch (_) {}
    return hash;
  }

  #pruneCache(maxBytes = 64 * 1024 * 1024) {
    try {
      const files = fs
        .readdirSync(this.dirs.cache)
        .map((f) => {
          const full = path.join(this.dirs.cache, f);
          const st = fs.statSync(full);
          return { full, size: st.size, at: st.mtimeMs };
        })
        .sort((a, b) => a.at - b.at);
      let total = files.reduce((n, f) => n + f.size, 0);
      for (const f of files) {
        if (total <= maxBytes) break;
        fs.rmSync(f.full, { force: true });
        total -= f.size;
      }
    } catch (_) {}
  }
}

module.exports = { Store, defaultRoot };
