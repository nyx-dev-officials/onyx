'use strict';

/**
 * oNyX core protocol.
 *
 * Every frame is a single length-prefixed unit on the pipe:
 *
 *   uint32  length     byte length of the body that follows
 *   uint32  type       one of MSG.*
 *   uint32  seq        monotonic per direction, for log cursors and dedupe
 *   body    <length>   UTF-8 JSON
 *
 * A frame is validated before its JSON is parsed and before it can reach the
 * hub. Anything malformed closes the connection rather than being tolerated —
 * a half-parsed frame from an unknown peer is never "best effort".
 */

const MAX_BODY = 8 * 1024 * 1024; // a single script may not exceed 8 MiB
const HEADER_BYTES = 12;

const MSG = Object.freeze({
  HELLO: 0x01, // client -> host, first frame, carries auth proof
  WELCOME: 0x02, // host -> client, handshake accepted
  STATE: 0x03, // client -> host, client/place/player snapshot
  LOAD: 0x04, // host -> client, bytecode payload by content hash
  EXEC: 0x05, // host -> client, run a loaded hash
  RESULT: 0x06, // client -> host, execution outcome
  LOG: 0x07, // client -> host, runtime log line
  PING: 0x08, // either direction
  PONG: 0x09, // reply to PING
  BYE: 0x0a, // either direction, graceful close
});

const MSG_NAME = Object.freeze(
  Object.fromEntries(Object.entries(MSG).map(([k, v]) => [v, k]))
);

/** Errors a caller is allowed to see. Never leak pipe/OS details upward. */
class ProtocolError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

function encodeFrame(type, seq, body) {
  if (!Number.isInteger(type) || !MSG_NAME[type]) {
    throw new ProtocolError('bad_type', `unknown message type ${type}`);
  }
  if (!Number.isInteger(seq) || seq < 0) {
    throw new ProtocolError('bad_seq', `invalid sequence ${seq}`);
  }
  const payload = Buffer.from(
    typeof body === 'string' ? body : JSON.stringify(body ?? {}),
    'utf8'
  );
  if (payload.length > MAX_BODY) {
    throw new ProtocolError('too_large', `frame body ${payload.length} exceeds ${MAX_BODY}`);
  }
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  out.writeUInt32LE(payload.length, 0);
  out.writeUInt32LE(type, 4);
  out.writeUInt32LE(seq, 8);
  payload.copy(out, HEADER_BYTES);
  return out;
}

/**
 * Reads frames off a growing buffer. The pipe delivers arbitrary chunk
 * boundaries, so every decode is "do I have a whole frame yet?".
 */
class FrameDecoder {
  constructor({ maxBody = MAX_BODY } = {}) {
    this.buffer = Buffer.alloc(0);
    this.maxBody = maxBody;
  }

  /** @returns {Array<{type:number, seq:number, body:object}>} complete frames */
  push(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames = [];
    let offset = 0;
    while (this.buffer.length - offset >= HEADER_BYTES) {
      const length = this.buffer.readUInt32LE(offset);
      if (length > this.maxBody) {
        throw new ProtocolError('too_large', `declared body ${length} exceeds ${this.maxBody}`);
      }
      const end = offset + HEADER_BYTES + length;
      if (this.buffer.length < end) break;
      const type = this.buffer.readUInt32LE(offset + 4);
      const seq = this.buffer.readUInt32LE(offset + 8);
      if (!MSG_NAME[type]) {
        throw new ProtocolError('bad_type', `unknown message type ${type}`);
      }
      const raw = this.buffer.toString('utf8', offset + HEADER_BYTES, end);
      let body = {};
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch (_) {
          throw new ProtocolError('bad_json', 'frame body is not valid JSON');
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new ProtocolError('bad_json', 'frame body must be a JSON object');
        }
      }
      frames.push({ type, seq, body });
      offset = end;
    }
    this.buffer = offset === 0 ? this.buffer : this.buffer.subarray(offset);
    return frames;
  }

  get pending() {
    return this.buffer.length;
  }
}

module.exports = { MSG, MSG_NAME, MAX_BODY, HEADER_BYTES, ProtocolError, encodeFrame, FrameDecoder };
