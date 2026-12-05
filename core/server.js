'use strict';

const net = require('net');
const { Connection } = require('./connection');
const { pipeName, pipeSecurityDescriptor, isWindows } = require('./pipeSecurity');

/**
 * Pipe server for one host session.
 *
 * Accepts connections from injected targets only. There is no TCP listener and
 * no HTTP surface anywhere in the core: nothing on the machine, and no webpage
 * the user opens, can reach this.
 *
 * Injected targets dial back knowing only the pipe path; identity is proven in
 * the HELLO frame, not by who managed to connect.
 */

const MAX_CONNECTIONS = 32;

class PipeServer {
  #server = null;
  #connections = new Set();
  #session;
  #log;

  constructor({ session, onConnection, onLog }) {
    this.#session = session;
    this.onConnection = onConnection || (() => {});
    this.#log = onLog || (() => {});
    this.path = null;
  }

  async start() {
    if (!isWindows) {
      return { ok: false, error: 'unsupported', reason: 'pipe transport requires Windows' };
    }
    const sec = pipeSecurityDescriptor();
    if (!sec.supported) {
      return { ok: false, error: 'unsupported', reason: sec.reason };
    }

    this.path = pipeName(this.#session.id);
    const server = net.createServer((socket) => this.#accept(socket));
    server.maxConnections = MAX_CONNECTIONS;

    const listening = await new Promise((resolve) => {
      const onErr = (err) => resolve({ ok: false, error: 'listen_failed', reason: err.message });
      server.once('error', onErr);
      try {
        server.listen(this.path, () => {
          server.removeListener('error', onErr);
          resolve({ ok: true });
        });
      } catch (err) {
        resolve({ ok: false, error: 'listen_failed', reason: err.message });
      }
    });

    if (!listening.ok) {
      try {
        server.close();
      } catch (_) {}
      return listening;
    }

    server.on('error', (err) => this.#log('error', `pipe server: ${err.message}`));
    this.#server = server;
    this.#log('info', `pipe listening: ${this.path}`);
    return { ok: true, path: this.path, sddl: sec.sddl };
  }

  #accept(socket) {
    if (this.#connections.size >= MAX_CONNECTIONS) {
      try {
        socket.destroy();
      } catch (_) {}
      return;
    }
    try {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10_000);
    } catch (_) {}

    const conn = new Connection({ socket, session: this.#session });
    this.#connections.add(conn);

    conn.on('closed', ({ reason }) => {
      this.#connections.delete(conn);
      this.#log('info', `connection closed: pid=${conn.pid || 'unknown'} reason=${reason}`);
    });

    this.onConnection(conn);
  }

  /** Live connections whose handshake completed and whose id is in `ids`. */
  connectionsFor(ids) {
    const wanted = new Set(ids || []);
    return Array.from(this.#connections).filter(
      (c) => c.isOpen && c.clientId && wanted.has(c.clientId)
    );
  }

  get count() {
    return this.#connections.size;
  }

  closeAll() {
    for (const conn of Array.from(this.#connections)) conn.close('host_shutdown');
    this.#connections.clear();
  }

  async stop() {
    this.closeAll();
    if (!this.#server) return;
    const server = this.#server;
    this.#server = null;
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch (_) {
        resolve();
      }
    });
  }
}

module.exports = { PipeServer, MAX_CONNECTIONS };
