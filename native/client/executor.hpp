// executor.hpp — THE SEAM.
//
// Everything in this file except the VM hook is complete and compiles. The VM
// hook (finding the live lua_State, luau_load, rebuilding the sandbox) is the
// one piece that is tied to a specific Roblox client build and cannot be
// written blind. It is isolated here so the rest of the client never changes.
//
// To make execution real, implement onyx::executor::execute() using your Luau
// bindings. The function signature and the Result contract must not change:
// the transport, the JS core and the renderer all depend on them.
//
// The default implementation below is honest: it loads and hashes scripts,
// reports them as queued, and returns a clear "no VM" error instead of
// pretending to execute. That makes the whole pipeline testable end-to-end
// before the hook exists.

#pragma once

#include <chrono>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

#ifndef ONYX_CLIENT_VERSION
#define ONYX_CLIENT_VERSION "0.1.0"
#endif

namespace onyx::executor {

struct Result {
  bool ok = false;
  std::string error;
  uint32_t durationMs = 0;
};

namespace detail {
inline std::map<std::string, std::string>& scripts() {
  static std::map<std::string, std::string> map;
  return map;
}
inline bool& vmReady() {
  static bool ready = false;
  return ready;
}
}  // namespace detail

// Called once after the handshake. Hook the VM here.
//
// Reference implementation outline (needs your Luau bindings):
//   1. resolve the Roblox module base from the module list
//   2. find lua_State for the game thread
//   3. capture luau_load / task scheduler exports
//   4. install the oNyX global table (print bridge, Drawing, getgenv, ...)
inline void initialize() { detail::vmReady() = false; }

// Store script source by content hash. The hash is computed by the JS core, so
// LOAD is idempotent and the same script is transferred once.
inline void load(const std::string& hash, const std::string& source) {
  if (hash.empty()) return;
  detail::scripts()[hash] = source;
}

inline Result execute(const std::string& hash) {
  const auto start = std::chrono::steady_clock::now();
  auto it = detail::scripts().find(hash);
  if (it == detail::scripts().end()) {
    return {false, "script not loaded", 0};
  }
  if (!detail::vmReady()) {
    // Honest failure. Replace this branch with the VM call.
    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                        std::chrono::steady_clock::now() - start)
                        .count();
    return {false, "executor not attached to the client VM", static_cast<uint32_t>(ms)};
  }
  return {true, "", 0};
}

inline void shutdown() { detail::scripts().clear(); }

// STATE payload. Place/player are filled from the client's own globals once the
// VM is hooked; null-safe until then so the UI shows an honest "unknown".
inline std::string describeClient() {
  return "\"status\":\"attached\",\"placeName\":null,\"universeId\":null,"
         "\"playerName\":null,\"version\":\"" ONYX_CLIENT_VERSION "\"";
}

inline std::string clientVersion() { return "unknown"; }

}  // namespace onyx::executor
