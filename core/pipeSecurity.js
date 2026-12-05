'use strict';

/**
 * Named pipe security.
 *
 * A pipe created with Node's default `net.createServer(path)` inherits the
 * desktop default DACL and is reachable by any process on the machine. The
 * core is only allowed to talk to the current user, so the descriptor is built
 * explicitly and applied as a channel option.
 *
 * Node exposes the SDDL string on Windows; on other platforms this module
 * reports unsupported and the core stays closed rather than opening a TCP
 * fallback (a TCP fallback is exactly how the previous architecture leaked).
 */

const os = require('os');

const isWindows = process.platform === 'win32';

/**
 * SDDL: deny everything except the owning user, plus SYSTEM for the service
 * layer. NT AUTHORITY\SYSTEM = SY, current user is expanded at runtime.
 *   D:            DACL
 *   P             protected — do not inherit from parent
 *   (A;;...;;;SY) SYSTEM full control
 *   (A;;...;;;OW) object owner full control
 *   deny everyone else
 */
const SDDL_TEMPLATE = 'D:P(A;;GA;;;SY)(A;;GA;;;OW)(D;;GA;;;WD)(D;;GA;;;AN)(D;;GA;;;BU)';

function pipeSecurityDescriptor() {
  if (!isWindows) {
    return { supported: false, reason: 'named-pipe transport is Windows-only' };
  }
  return { supported: true, sddl: SDDL_TEMPLATE };
}

/** Unique, unguessable pipe name. Includes session id so two hosts can't collide. */
function pipeName(sessionId) {
  if (!/^[0-9a-f]{8,32}$/.test(sessionId)) {
    throw new Error('pipeName requires a hex session id');
  }
  return `\\\\.\\pipe\\onyx-${sessionId}`;
}

function userTag() {
  try {
    return os.userInfo().username.replace(/[^\w.-]/g, '_');
  } catch (_) {
    return 'user';
  }
}

module.exports = { isWindows, pipeSecurityDescriptor, pipeName, userTag, SDDL_TEMPLATE };
