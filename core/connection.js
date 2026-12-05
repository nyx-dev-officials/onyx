'use strict';

const { EventEmitter } = require('events');
const { MSG, ProtocolError, FrameDecoder, encodeFrame } = require('./protocol');

/**
 * One connected target. Owns its own framing, its own seq counters and its own
 * lifecycle. Nothing above this layer knows what a socket is.
 *
 * States: new -> greeting -> open -> closed
 * A connection that sends anything other than HELLO first is closed on the
 * spot. A connection that sends HELLO without a valid proof is closed on the
 * spot. There is no unauthenticated "open" state at any point.
 */

const IDLE_TIMEOUT_MS = 30_000; // no traffic from a peer for this long -> drop
const HANDSHAKE_TIMEOUT_MS = 5_000; // HELLO must arrive within this
const HEARTBEAT_MS = 10_000; // keep-alive PING so an idle game is not dropped

class Connection extends EventEmitter {
  #socket;
  #session;
  #decoder;
  #seqOut = 0;
  #lastSeqIn = -1;
  #idleTimer;
  #handshakeTimer;
  #heartbeatTimer;
  #closed = false;

  constructor({ socket, session, remotePid = null }) {
    super();
    this.#socket = socket;
    this.#session = session;
    this.remotePid = remotePid;
    this.state = 'new';
    this.pid = null;
    this.clientId = null;
    this.state_snapshot = null;
    this.connectedAt = null;
    this.#decoder = new FrameDecoder();

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (err) => this.#abort('socket_error', err.message));
    socket.on('close', () => this.#abort('socket_closed'));

    this.#handshakeTimer = setTimeout(
      () => this.#abort('handshake_timeout'),
      HANDSHAKE_TIMEOUT_MS
    );
    this.#armIdle();
  }

  get isOpen() {
    return this.state === 'open' && !this.#closed;
  }

  #armIdle() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => this.#abort('idle_timeout'), IDLE_TIMEOUT_MS);
  }

  #onData(chunk) {
    if (this.#closed) return;
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch (err) {
      this.#abort('protocol_error', err.message);
      return;
    }
    for (const frame of frames) {
      if (this.#closed) return;
      this.#armIdle();
      try {
        this.#onFrame(frame);
      } catch (err) {
        this.#abort('frame_error', err instanceof Error ? err.message : String(err));
        return;
      }
    }
  }

  #onFrame({ type, seq, body }) {
    if (this.state !== 'open') {
      if (type !== MSG.HELLO) {
        throw new ProtocolError('expected_hello', `first frame must be HELLO, got ${type}`);
      }
      this.#onHello(body);
      return;
    }

    // Strictly monotonic per direction: a replayed or reordered frame is fatal.
    if (seq <= this.#lastSeqIn) {
      throw new ProtocolError('bad_seq', `sequence ${seq} not greater than ${this.#lastSeqIn}`);
    }
    this.#lastSeqIn = seq;

    switch (type) {
      case MSG.STATE:
        this.#onState(body);
        break;
      case MSG.RESULT:
        this.emit('result', { ...body, receivedAt: Date.now() });
        break;
      case MSG.LOG:
        this.emit('log', {
          clientId: this.clientId,
          level: body.level === 'warn' || body.level === 'error' ? body.level : 'info',
          text: typeof body.text === 'string' ? body.text.slice(0, 4096) : '',
          at: Number.isFinite(body.at) ? body.at : Date.now(),
        });
        break;
      case MSG.PING:
        this.send(MSG.PONG, {});
        break;
      case MSG.PONG:
        break;
      case MSG.BYE:
        this.#abort('peer_bye');
        break;
      default:
        throw new ProtocolError('unexpected', `type ${type} not valid from client`);
    }
  }

  #onHello(body) {
    const pid = Number.isInteger(body.pid) && body.pid > 0 ? body.pid : this.remotePid;
    if (!pid) {
      throw new ProtocolError('no_pid', 'HELLO carried no pid');
    }
    if (this.remotePid && pid !== this.remotePid) {
      throw new ProtocolError('pid_mismatch', `HELLO pid ${pid} != expected ${this.remotePid}`);
    }
    const ok = this.#session.verify({ challenge: body.challenge, pid, proof: body.proof });
    this.#session.consume(body.challenge);
    if (!ok) {
      this.emit('auth_failed', { pid });
      throw new ProtocolError('auth_failed', 'handshake proof rejected');
    }

    clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = null;
    this.pid = pid;
    this.clientId = `onyx-${pid}`;
    this.state = 'open';
    this.connectedAt = Date.now();
    this.send(MSG.WELCOME, {
      clientId: this.clientId,
      version: typeof body.version === 'string' ? body.version.slice(0, 64) : null,
      robuxVersion: typeof body.clientVersion === 'string' ? body.clientVersion.slice(0, 64) : null,
    });
    this.#heartbeatTimer = setInterval(() => this.send(MSG.PING, {}), HEARTBEAT_MS);
    this.emit('ready', { pid, clientId: this.clientId, version: body.version || null });
  }

  #onState(body) {
    const snapshot = {
      pid: this.pid,
      clientId: this.clientId,
      status: ['attached', 'waiting', 'attaching', 'failed', 'none'].includes(body.status)
        ? body.status
        : 'attached',
      placeName: typeof body.placeName === 'string' ? body.placeName.slice(0, 128) : null,
      universeId: Number.isFinite(body.universeId) ? body.universeId : null,
      playerName: typeof body.playerName === 'string' ? body.playerName.slice(0, 64) : null,
      version: typeof body.version === 'string' ? body.version.slice(0, 64) : null,
      attachedAt: this.connectedAt || Date.now(),
    };
    this.state_snapshot = snapshot;
    this.emit('state', snapshot);
  }

  send(type, body) {
    if (this.#closed) return false;
    let buf;
    try {
      buf = encodeFrame(type, this.#seqOut++, body);
    } catch (err) {
      this.emit('error_local', err);
      return false;
    }
    try {
      this.#socket.write(buf);
      return true;
    } catch (err) {
      this.#abort('write_failed', err.message);
      return false;
    }
  }

  close(reason = 'local_close') {
    this.#abort(reason);
  }

  #abort(reason, detail) {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (this.#handshakeTimer) clearTimeout(this.#handshakeTimer);
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#idleTimer = null;
    this.#handshakeTimer = null;
    this.#heartbeatTimer = null;
    this.state = 'closed';
    try {
      // send() refuses once #closed is set, so write the farewell by hand.
      if (reason !== 'socket_closed' && this.#socket.writable) {
        this.#socket.write(encodeFrame(MSG.BYE, this.#seqOut++, {}));
      }
    } catch (_) {}
    try {
      this.#socket.destroy();
    } catch (_) {}
    this.emit('closed', { reason, detail: detail || null, pid: this.pid });
  }
}

module.exports = { Connection, IDLE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS };
