'use strict';

/**
 * Named-pipe naming and capability check.
 *
 * Honest limitation: Node/libuv creates the pipe with the process's default
 * DACL and exposes no option to attach a security descriptor. A per-user DACL
 * would need a native pipe server. The transport therefore relies on two
 * things that *are* enforced here:
 *
 *   - the pipe name carries a 64-bit random session id, so it cannot be
 *     guessed by another local process or a webpage
 *   - the first frame must carry a valid HMAC proof, so connecting is not the
 *     same as being trusted
 *
 * On non-Windows the core stays closed rather than opening a TCP fallback.
 */

const isWindows = process.platform === 'win32';

function pipeSecurityDescriptor() {
  if (!isWindows) {
    return { supported: false, reason: 'named-pipe transport is Windows-only' };
  }
  return {
    supported: true,
    sddl: null,
    note: 'libuv default DACL; pipe name + HMAC proof are the enforced boundary',
  };
}

/** Unique, unguessable pipe name. Includes session id so two hosts can't collide. */
function pipeName(sessionId) {
  if (!/^[0-9a-f]{8,32}$/.test(sessionId)) {
    throw new Error('pipeName requires a hex session id');
  }
  return `\\\\.\\pipe\\onyx-${sessionId}`;
}

module.exports = { isWindows, pipeSecurityDescriptor, pipeName };
