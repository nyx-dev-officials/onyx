'use strict';

const path = require('path');
const { Session } = require('./session');
const { PipeServer } = require('./server');
const { ClientHub } = require('./clientHub');
const { Store } = require('./store');
const { MSG } = require('./protocol');
const { injector } = require('./injectorBridge');

/**
 * oNyX engine facade.
 *
 * Implements the renderer's EngineAdapter contract exactly, so the UI never
 * imports anything concrete. The renderer subscribes and receives pushes; it
 * never polls.
 *
 * Layering:
 *   engine  -> hub (deltas) / server (pipe) / store (disk) / injector (native)
 *   nothing above engine knows about sockets, frames or Win32.
 */

const EXEC_TIMEOUT_MS = 15_000;

class Engine {
  constructor({ store = null, logger = null } = {}) {
    this.hub = new ClientHub();
    this.session = new Session();
    this.store = store || new Store();
    this.server = null;
    this.log = logger || (() => {});
    this.started = false;
    this.startError = null;
    this.pendingExec = new Map(); // hash -> Set of result listeners
    this.injecting = new Set(); // pids with an injection in flight
    this.attaching = false; // an attach pass is running
    this.nativeInfo = null;
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    if (this.started) return { ok: true };
    try {
      this.store.init();
    } catch (_) {}

    this.server = new PipeServer({
      session: this.session,
      onConnection: (conn) => this.#wireConnection(conn),
      onLog: (level, text) => this.log(level, text),
    });

    const listen = await this.server.start();
    if (!listen.ok) {
      this.startError = listen.error || 'listen_failed';
      this.log('error', `core did not start: ${JSON.stringify(listen)}`);
      // The core still works read-only (workspace, settings); it just cannot attach.
      this.started = true;
      return { ok: false, ...listen };
    }

    // The native addon is deliberately not loaded here. It is a Windows DLL
    // whose failure mode is a hard process exit (an ABI mismatch kills Electron
    // before any JS can catch it), so it is loaded on the first attach instead
    // of standing between the user and the window.
    this.started = true;
    return { ok: true, pipe: listen.path };
  }

  /** Resolve the native injector once, on first use. */
  async #ensureNative() {
    if (this.nativeInfo) return this.nativeInfo;
    const native = await injector.initialize({ dllPath: this.#dllPath() });
    this.nativeInfo = native;
    if (!native.ok) {
      this.log('warn', `native injector unavailable: ${native.reason || native.error}`);
    }
    return native;
  }

  async stop() {
    this.server && (await this.server.stop());
    this.hub.dispose();
    try {
      await injector.shutdown();
    } catch (_) {}
    this.started = false;
  }

  #dllPath() {
    try {
      // eslint-disable-next-line global-require
      const { app } = require('electron');
      if (app && app.isPackaged) {
        return path.join(process.resourcesPath, 'native', 'onyx_client.dll');
      }
    } catch (_) {}
    return path.join(__dirname, '..', 'native', 'build', 'Release', 'onyx_client.dll');
  }

  #wireConnection(conn) {
    conn.on('ready', ({ pid, clientId }) => {
      this.hub.pushLog({
        clientId,
        level: 'info',
        text: `attached (pid ${pid})`,
        at: Date.now(),
      });
    });

    conn.on('state', (snapshot) => {
      this.hub.upsert(snapshot);
    });

    conn.on('log', (entry) => this.hub.pushLog(entry));

    conn.on('result', (body) => this.#settleExecute(body));

    conn.on('auth_failed', ({ pid }) => {
      this.log('error', `peers rejected a handshake from pid ${pid}`);
    });

    conn.on('closed', ({ pid }) => {
      if (pid) this.hub.remove(`onyx-${pid}`);
    });
  }

  // ------------------------------------------------------------ EngineAdapter

  async info() {
    return {
      version: this.nativeInfo && this.nativeInfo.version ? this.nativeInfo.version : '0.1.0',
      initialized: this.started,
      transport: this.server && this.server.path ? 'pipe' : null,
      error: this.startError,
    };
  }

  async getClients() {
    return this.hub.clients;
  }

  subscribeClients(listener) {
    return this.hub.subscribeClients(listener);
  }

  subscribeLogs(listener) {
    return this.hub.subscribeLogs(listener);
  }

  async attach() {
    // Auto-attach ticks every few seconds; a second pass must not start a
    // native injection on top of a running one, because the injector is
    // synchronous and that would block the main process twice over.
    if (this.attaching) return { ok: true, attached: 0, candidates: 0, skipped: true };
    this.attaching = true;
    try {
      return await this.#attachOnce();
    } finally {
      this.attaching = false;
    }
  }

  async #attachOnce() {
    if (!this.started) {
      const err = new Error('core not started');
      err.code = 'not_initialized';
      throw err;
    }
    const native = await this.#ensureNative();
    if (!native.ok) {
      const err = new Error(`native injector unavailable: ${native.reason || native.error}`);
      err.code = 'unsupported';
      throw err;
    }
    const all = await injector.listTargets();
    this.log('info', `attach scan: ${all.length} roblox target(s)${all.length ? ` [${all.join(', ')}]` : ''}`);
    if (!all.length) {
      return {
        ok: false,
        attached: 0,
        candidates: 0,
        error: 'No Roblox process found. Start RobloxPlayerBeta.exe, then press Attach.',
      };
    }

    // A client already in the hub must not be injected again: LoadLibrary
    // would return the loaded module and onyxBootstrap would start a second
    // session thread, giving one game two connections.
    const connected = new Set(this.hub.clients.map((c) => c.pid));
    const pids = all.filter((pid) => !connected.has(pid) && !this.injecting.has(pid));
    if (!pids.length) return { ok: true, attached: 0, candidates: all.length };

    let attached = 0;
    let failure = null;
    for (const pid of pids) {
      this.injecting.add(pid);
      try {
        const challenge = this.session.challenge(pid);
        const result = await injector.inject({
          pid,
          pipe: this.server.path,
          bootstrap: this.session.bootstrap(pid, challenge.challenge),
        });
        if (result && result.ok) {
          // Success is the handshake, not the injector's return: the injected
          // side must connect back and complete HELLO before we call it attached.
          const handshake = await this.#waitForHandshake(pid, 5000);
          if (handshake) {
            attached += 1;
            this.log('info', `handshake confirmed for pid ${pid}`);
          } else {
            const detail = 'injector returned ok but no handshake was observed within 5s';
            this.log('error', `attach to pid ${pid} incomplete: ${detail}`);
            if (!failure) failure = { pid, detail };
          }
        } else {
          // The native side knows exactly which Win32 call failed; dropping it
          // makes attach look like "nothing happened".
          const detail = [result && result.error, result && result.reason]
            .filter(Boolean)
            .join(': ');
          this.log('error', `inject into pid ${pid} failed: ${detail || 'unknown'}`);
          if (!failure) failure = { pid, detail: detail || 'unknown' };
        }
      } finally {
        this.injecting.delete(pid);
      }
    }
    // Candidates on disk but none attached is a failure, not "no clients":
    // reporting ok here told the user the game was not running.
    if (!attached && failure) {
      return {
        ok: false,
        attached: 0,
        candidates: all.length,
        error: `Roblox is running (pid ${failure.pid}) but injection failed: ${failure.detail}`,
      };
    }
    return { ok: true, attached, candidates: all.length };
  }

  async #waitForHandshake(pid, timeoutMs) {
    const deadline = Date.now() + Math.max(0, timeoutMs || 0);
    while (Date.now() < deadline) {
      if (this.hub.clients.some((c) => c.pid === pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return this.hub.clients.some((c) => c.pid === pid);
  }

  async killAll() {
    const pids = this.hub.clients.map((c) => c.pid).filter(Boolean);
    let killed = false;
    for (const pid of pids) {
      const r = await this.kill(pid);
      killed = killed || !!(r && r.killed);
    }
    return { ok: true, killed };
  }

  /**
   * Detach, never terminate. The Roblox process keeps running: the pipe is
   * closed and the injected session thread exits. Killing the game (what the
   * previous executor did) is not an acceptable "close" action.
   */
  async kill(pid) {
    const id = `onyx-${pid}`;
    const conns = this.server ? this.server.connectionsFor([id]) : [];
    if (!conns.length && !this.hub.clients.some((c) => c.clientId === id)) {
      return { ok: true, killed: false };
    }
    for (const conn of conns) conn.close('client_detached');
    this.hub.remove(id);
    return { ok: true, killed: true };
  }

  async execute(clientIds, source) {
    const targets = Array.isArray(clientIds) ? clientIds : [];
    if (!targets.length) {
      return [{ ok: false, error: 'no target clients', durationMs: 0 }];
    }
    if (typeof source !== 'string' || !source.trim()) {
      return targets.map(() => ({ ok: false, error: 'empty script', durationMs: 0 }));
    }

    const hash = this.store.cacheScript(source);
    const started = Date.now();

    // Send LOAD once per connected client, then EXEC. Source crosses the pipe
    // a single time and is addressed by hash from then on.
    const sent = [];
    for (const conn of this.server ? this.server.connectionsFor(targets) : []) {
      if (!targets.includes(conn.clientId)) continue;
      conn.send(MSG.LOAD, { hash, source });
      conn.send(MSG.EXEC, { hash, startedAt: started });
      sent.push(conn);
    }

    const missing = targets.filter((id) => !sent.some((c) => c.clientId === id));
    const results = missing.map(() => ({
      ok: false,
      error: 'client not connected',
      durationMs: Date.now() - started,
    }));

    if (!sent.length) return results;

    const settled = await new Promise((resolve) => {
      const bucket = new Map(sent.map((c) => [c.clientId, null]));
      const handlers = this.pendingExec.get(hash) || new Set();
      this.pendingExec.set(hash, handlers);
      let timer = null;
      const finish = () => {
        if (timer) clearTimeout(timer);
        handlers.delete(onResult);
        if (handlers.size === 0) this.pendingExec.delete(hash);
        resolve(bucket);
      };
      const onResult = (body) => {
        const id = body.clientId || (body.pid ? `onyx-${body.pid}` : null);
        if (!id || !bucket.has(id)) return;
        bucket.set(id, {
          ok: body.ok === true,
          error: body.error ? String(body.error).slice(0, 512) : null,
          durationMs: Number.isFinite(body.durationMs) ? body.durationMs : Date.now() - started,
        });
        if (Array.from(bucket.values()).every(Boolean)) finish();
      };
      timer = setTimeout(finish, EXEC_TIMEOUT_MS);
      handlers.add(onResult);
    });

    for (const value of settled.values()) {
      results.push(value || { ok: false, error: 'timed out', durationMs: Date.now() - started });
    }
    return results;
  }

  #settleExecute(body) {
    if (!body || !body.hash) return;
    const handlers = this.pendingExec.get(body.hash);
    if (!handlers) return;
    for (const onResult of Array.from(handlers)) onResult(body);
  }

  async setSetting(key, value) {
    const settings = this.store.read('settings', {});
    const next = { ...settings, [key]: !!value };
    this.store.write('settings', next);
    if (this.nativeInfo && this.nativeInfo.ok) {
      await injector.setSetting(key, value).catch(() => {});
    }
  }

  async getWorkspace() {
    const ws = this.store.read('workspace', { sheets: [], active: null });
    if (!ws || !Array.isArray(ws.sheets)) return { sheets: [], active: null };
    return ws;
  }

  async saveWorkspace(workspace) {
    const safe = {
      active: workspace && typeof workspace.active === 'string' ? workspace.active : null,
      sheets: Array.isArray(workspace && workspace.sheets)
        ? workspace.sheets
            .filter((s) => s && typeof s.id === 'string')
            .map((s) => ({
              id: s.id,
              name: String(s.name || 'Untitled').slice(0, 120),
              data: s.data,
            }))
        : [],
    };
    return this.store.write('workspace', safe);
  }
}

module.exports = { Engine };
