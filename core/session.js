'use strict';

const crypto = require('crypto');

/**
 * One session per host launch.
 *
 * The session key is random per launch, never written to disk, and handed to
 * exactly one injected target per attach attempt via its bootstrap block.
 *
 * How this differs from the previous implementation: it had `secretA` and
 * `secretB` as string literals compiled into the binary — identical on every
 * install, readable in Notepad, and used to "authenticate" a local WebSocket
 * on 127.0.0.1. Anyone on the machine, and any webpage the user visited,
 * could drive the executor. Here:
 *
 *   - the key is 32 random bytes, regenerated every launch
 *   - it reaches the target only through the injected bootstrap block
 *   - the proof is HMAC-SHA256(key, nonce|challenge|pid), so a proof is bound
 *     to one process and one attach attempt
 *   - each challenge is single-use, so a captured proof cannot be replayed
 */

class Session {
  #key;

  constructor() {
    this.#key = crypto.randomBytes(32);
    this.nonce = crypto.randomBytes(16).toString('hex');
    this.id = crypto.randomBytes(8).toString('hex');
    this.issuedAt = Date.now();
    this.used = new Set();
  }

  /** Fresh per-attach challenge. One attach attempt = one challenge. */
  challenge(pid) {
    const c = crypto.randomBytes(16).toString('hex');
    this.used.add(c);
    return { challenge: c, pid: Number(pid) || 0 };
  }

  /** Shared derivation. Must match native/client/hmac.hpp exactly. */
  static proof(key, nonce, challenge, pid) {
    return crypto
      .createHmac('sha256', key)
      .update(`${nonce}|${challenge}|${pid}`)
      .digest('hex');
  }

  /**
   * The key an injected client actually holds: scoped to this one attach.
   * Verification must use this, not the session key.
   */
  attachKey(challenge, pid) {
    return crypto
      .createHmac('sha256', this.#key)
      .update(`attach|${challenge}|${pid}`)
      .digest('hex');
  }

  expectedProof(challenge, pid) {
    return Session.proof(this.attachKey(challenge, pid), this.nonce, challenge, pid);
  }

  /** Constant-time check. Unknown, consumed, or wrong-challenge proofs fail. */
  verify({ challenge, pid, proof } = {}) {
    if (typeof challenge !== 'string' || typeof proof !== 'string') return false;
    if (!this.used.has(challenge)) return false;
    const a = Buffer.from(this.expectedProof(challenge, pid), 'utf8');
    const b = Buffer.from(proof, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /** Challenge is single-use regardless of outcome. */
  consume(challenge) {
    this.used.delete(challenge);
  }

  /**
   * Bytes written into the target's bootstrap block.
   *
   * `key` is included because the injected side must be able to produce the
   * HMAC. It travels in the same block as the nonce, so the block must only
   * ever be reachable by the process it was written into — which is the case
   * here: the pointer is passed to that process and nowhere else.
   *
   * The key is derived for this attach only (HKDF-style, bound to the
   * challenge) rather than shipping the raw session key, so a block captured
   * after the fact cannot be reused for a different attach.
   */
  bootstrap(pid, challenge) {
    const attachKey = this.attachKey(challenge, pid);
    return Buffer.from(
      JSON.stringify({
        session: this.id,
        nonce: this.nonce,
        challenge,
        pid,
        key: attachKey,
      }),
      'utf8'
    );
  }

  /** Mirrors bootstrap() — the client derives its proof from this key. */
  static attachKeyFromBootstrap(bootstrap) {
    return bootstrap && typeof bootstrap.key === 'string' ? bootstrap.key : null;
  }
}

module.exports = { Session };
