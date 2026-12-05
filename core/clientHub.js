'use strict';

const { EventEmitter } = require('events');

/**
 * The single source of client truth for the whole app.
 *
 * Replaces the old design, which polled the native addon every 200ms, stringified
 * the entire client list, JSON.parse'd it in the main process, sent the whole
 * array over IPC, and let the renderer re-render on it. That is four
 * serializations per tick forever.
 *
 * Here:
 *   - connections push; nothing polls
 *   - the hub keeps the authoritative map and emits *deltas*
 *   - renderer-facing subscribers are coalesced to one notification per frame
 *     (16ms), always with a full immutable snapshot, so React sees at most 60
 *     updates/sec regardless of how chatty the targets are
 */

const FLUSH_INTERVAL_MS = 16; // one broadcast per animation frame at most
const LOG_RING = 500;

class ClientHub extends EventEmitter {
  #clients = new Map(); // clientId -> snapshot
  #logs = [];
  #dirty = false;
  #flushTimer = null;
  #logListeners = new Set();
  #clientListeners = new Set();
  #lastSerialized = '';

  get clients() {
    return Array.from(this.#clients.values());
  }

  get size() {
    return this.#clients.size;
  }

  get attachedCount() {
    let n = 0;
    for (const c of this.#clients.values()) if (c.status === 'attached') n += 1;
    return n;
  }

  upsert(snapshot) {
    if (!snapshot || !snapshot.clientId) return false;
    const prev = this.#clients.get(snapshot.clientId);
    if (prev && sameSnapshot(prev, snapshot)) return false;
    this.#clients.set(snapshot.clientId, snapshot);
    this.#markDirty();
    return true;
  }

  remove(clientId) {
    if (!this.#clients.delete(clientId)) return false;
    this.#markDirty();
    return true;
  }

  #markDirty() {
    this.#dirty = true;
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.#flush();
    }, FLUSH_INTERVAL_MS);
    if (this.#flushTimer.unref) this.#flushTimer.unref();
  }

  #flush() {
    if (!this.#dirty) return;
    this.#dirty = false;
    const snapshot = this.clients;
    const serialized = JSON.stringify(snapshot);
    // Coalescing can still produce a no-op flush when changes cancel out.
    if (serialized === this.#lastSerialized) return;
    this.#lastSerialized = serialized;
    for (const fn of this.#clientListeners) {
      try {
        fn(snapshot);
      } catch (_) {}
    }
    this.emit('clients', snapshot);
  }

  subscribeClients(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#clientListeners.add(listener);
    listener(this.clients);
    return () => this.#clientListeners.delete(listener);
  }

  pushLog(entry) {
    this.#logs.push(entry);
    if (this.#logs.length > LOG_RING) this.#logs.splice(0, this.#logs.length - LOG_RING);
    for (const fn of this.#logListeners) {
      try {
        fn(entry);
      } catch (_) {}
    }
  }

  subscribeLogs(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#logListeners.add(listener);
    return () => this.#logListeners.delete(listener);
  }

  recentLogs(limit = LOG_RING) {
    return this.#logs.slice(-limit);
  }

  clearLogs() {
    this.#logs = [];
  }

  /** Force a broadcast even if nothing changed (used after reattach). */
  forceFlush() {
    this.#lastSerialized = '';
    this.#markDirty();
  }

  dispose() {
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = null;
    this.#clients.clear();
    this.#clientListeners.clear();
    this.#logListeners.clear();
    this.removeAllListeners();
  }
}

function sameSnapshot(a, b) {
  return (
    a.status === b.status &&
    a.placeName === b.placeName &&
    a.universeId === b.universeId &&
    a.playerName === b.playerName &&
    a.pid === b.pid &&
    a.version === b.version
  );
}

module.exports = { ClientHub, FLUSH_INTERVAL_MS, LOG_RING };
