// executor.hpp — the script execution seam.
//
// Implemented in executor.cpp with a real Luau VM (vendored by CMake). The VM
// lives in the injected client process, sandboxed, with output capture and a
// hard wall-clock limit. Roblox game state (game, workspace, players) needs the
// client's own lua_State and version-specific discovery: that stage is separate
// and must never be faked. Everything else here is real.

#pragma once

#include <cstdint>
#include <string>

#ifndef ONYX_CLIENT_VERSION
#define ONYX_CLIENT_VERSION "0.1.0"
#endif

namespace onyx::executor {

struct Result {
  bool ok = false;
  std::string error;
  std::string output;
  uint32_t durationMs = 0;
};

// Creates the VM. Safe to call more than once.
void initialize();

// Store script source by content hash (LOAD is idempotent).
void load(const std::string& hash, const std::string& source);

// Compiles and runs the script under a deadline. Output is captured.
Result execute(const std::string& hash);

void shutdown();

// STATE payload.
std::string describeClient();
std::string clientVersion();

}  // namespace onyx::executor
