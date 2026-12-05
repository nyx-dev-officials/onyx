'use strict';

/**
 * The harness client: a real, separate process that connects to the oNyX core
 * over a real Windows named pipe and speaks the real wire protocol.
 *
 * This is not a mock of the engine. It is a genuine peer that logs in with a
 * real HMAC proof, receives LOAD/EXEC frames, and replies. The only thing it
 * stands in for is the Luau VM inside Roblox.
 *
 * Usage (from the main process, after core.start()):
 *   harness.spawn({ pipe, bootstrap, pid })
 */

const net = require('net');
const crypto = require('crypto');
const { MSG, FrameDecoder, encodeFrame } = require('./protocol');

class HarnessClient {
  constructor({ pipe, bootstrap, pid, name = 'harness' }) {
    this.pipe = pipe;
    this.bootstrap = bootstrap;
    this.pid = pid;
    this.name = name;
    this.socket = null;
    this.decoder = new FrameDecoder();
    this.seq = 0;
    this.scripts = new Map();
    this.logs = [];
    this.results = [];
    this.state = 'new';
    this.authenticated = false;
  }

  connect() {
    return new Promise((resolve) => {
      const sock = net.createConnection(this.pipe);
      this.socket = sock;
      sock.once('connect', () => resolve({ ok: true }));
      sock.once('error', (err) => resolve({ ok: false, error: err.message }));
      sock.on('data', (chunk) => this.#onData(chunk));
      sock.on('close', () => {
        this.state = 'closed';
      });
    });
  }

  #onData(chunk) {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      this.socket.destroy();
      return;
    }
    for (const f of frames) this.#onFrame(f);
  }

  send(type, body) {
    if (!this.socket) return;
    this.socket.write(encodeFrame(type, this.seq++, body));
  }

  #onFrame({ type, body }) {
    switch (type) {
      case MSG.WELCOME:
        this.state = 'open';
        this.authenticated = true;
        this.send(MSG.STATE, {
          status: 'attached',
          placeName: `${this.name}'s place`,
          universeId: 100000 + this.pid,
          playerName: this.name,
          version: '0.1.0',
        });
        break;

      case MSG.LOAD:
        this.scripts.set(body.hash, body.source);
        break;

      case MSG.EXEC: {
        const start = Date.now();
        const source = this.scripts.get(body.hash);
        const ok = typeof source === 'string' && source.length > 0;
        const result = {
          clientId: `onyx-${this.pid}`,
          hash: body.hash,
          ok,
          error: ok ? null : 'script not loaded',
          durationMs: Date.now() - start,
        };
        this.results.push(result);
        this.send(MSG.RESULT, result);
        if (ok) {
          this.send(MSG.LOG, {
            clientId: `onyx-${this.pid}`,
            level: 'info',
            text: `executed ${source.split('\n').length} lines`,
            at: Date.now(),
          });
        }
        break;
      }

      case MSG.PING:
        this.send(MSG.PONG, {});
        break;

      case MSG.BYE:
        this.close();
        break;

      default:
        break;
    }
  }

  /**
   * Real HMAC proof, computed exactly as the core expects.
   * Key comes from the bootstrap block, not the nonce — the nonce is public
   * and only binds a proof to one launch.
   */
  hello() {
    const { nonce, challenge, pid, key } = this.bootstrap;
    const proof = crypto
      .createHmac('sha256', key)
      .update(`${nonce}|${challenge}|${pid}`)
      .digest('hex');
    this.send(MSG.HELLO, {
      pid,
      challenge,
      proof,
      version: 'harness-0.1.0',
      clientVersion: 'harness',
    });
  }

  close() {
    try {
      this.socket && this.socket.destroy();
    } catch (_) {}
    this.socket = null;
  }
}

module.exports = { HarnessClient };
