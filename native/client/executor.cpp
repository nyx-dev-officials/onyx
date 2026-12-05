// executor.cpp — a real Luau runtime for the injected client.
//
// Design notes (deliberately different from Xeno's version-offset executor):
//   - no remote download at execute time: the VM is linked into the DLL
//   - no version offsets: nothing is resolved by reverse-engineering Roblox
//   - no partial hooking: if the game state is unavailable, say so and stop
//   - every run has a wall-clock deadline and a capped output buffer, so a
//     runaway `while true do end` cannot freeze the host process
//
// The sandbox exposes print/warn, task.*, getgenv/setgenv and the standard
// Luau libraries. `game`, `workspace` and friends are intentionally absent:
// they belong to the Roblox client's state, not this VM, and inventing them
// would silently run scripts that do nothing.

#include "executor.hpp"

#include <chrono>
#include <cstring>
#include <map>
#include <mutex>
#include <string>

#include <Luau/Compiler.h>
#include <lua.h>
#include <lualib.h>

namespace onyx::executor {
namespace {

constexpr uint32_t kTimeoutMs = 2000;
constexpr size_t kMaxOutput = 64 * 1024;

std::mutex g_mutex;
lua_State* g_L = nullptr;
std::map<std::string, std::string> g_scripts;

struct RunCtx {
  std::string out;
  std::chrono::steady_clock::time_point deadline;
  bool timedOut = false;
};

RunCtx* ctxOf(lua_State* L) {
  return static_cast<RunCtx*>(lua_callbacks(L)->userdata);
}

void onInterrupt(lua_State* L, int) {
  RunCtx* ctx = ctxOf(L);
  if (ctx && std::chrono::steady_clock::now() > ctx->deadline) {
    ctx->timedOut = true;
    luaL_errorL(L, "execution timed out");
  }
}

void appendOut(RunCtx* ctx, const std::string& text) {
  if (!ctx) return;
  if (ctx->out.size() + text.size() > kMaxOutput) {
    if (ctx->out.size() < kMaxOutput) ctx->out += "[output truncated]\n";
    return;
  }
  ctx->out += text;
}

int capture(lua_State* L, const char* prefix) {
  RunCtx* ctx = ctxOf(L);
  const int n = lua_gettop(L);
  std::string line(prefix);
  for (int i = 1; i <= n; i++) {
    size_t len = 0;
    const char* s = luaL_tolstring(L, i, &len);
    if (i > 1) line += '\t';
    if (s && len) line.append(s, len);
    lua_pop(L, 1);
  }
  line += '\n';
  appendOut(ctx, line);
  return 0;
}

int l_print(lua_State* L) { return capture(L, ""); }
int l_warn(lua_State* L) { return capture(L, "[warn] "); }

int l_task_wait(lua_State* L) {
  lua_pushnumber(L, 0);
  return 1;
}

// Runs the function immediately. defer/delay collapse to the same behaviour:
// this VM has no scheduler, and pretending to defer would reorder output.
int l_task_call(lua_State* L) {
  const int n = lua_gettop(L);
  if (n < 1 || !lua_isfunction(L, 1)) return 0;
  lua_pushvalue(L, 1);
  for (int i = 2; i <= n; i++) lua_pushvalue(L, i);
  if (lua_pcall(L, n - 1, 0, 0) != 0) {
    RunCtx* ctx = ctxOf(L);
    const char* err = lua_tostring(L, -1);
    appendOut(ctx, std::string("task error: ") + (err ? err : "unknown") + "\n");
    lua_pop(L, 1);
  }
  return 0;
}

int l_task_nop(lua_State*) { return 0; }

int l_getgenv(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, "onyx_globals");
  return 1;
}

// Minimal compat: many scripts expect getfenv()/setfenv(). We return the
// global table; setfenv on level 0/1 updates globals. No per-function env
// magic, no sandbox escape.
int l_getfenv(lua_State* L) {
  (void)L;
  lua_pushvalue(L, LUA_GLOBALSINDEX);
  return 1;
}

int l_setfenv(lua_State* L) {
  if (lua_istable(L, -1)) {
    lua_pushvalue(L, -1);
    lua_replace(L, LUA_GLOBALSINDEX);
  }
  return 0;
}

void setGlobalFn(lua_State* L, const char* name, lua_CFunction fn) {
  lua_pushcfunction(L, fn, name);
  lua_setglobal(L, name);
}

bool buildVM() {
  lua_State* L = luaL_newstate();
  if (!L) return false;
  luaL_openlibs(L);

  lua_pushvalue(L, LUA_GLOBALSINDEX);
  lua_setfield(L, LUA_REGISTRYINDEX, "onyx_globals");

  setGlobalFn(L, "print", l_print);
  setGlobalFn(L, "warn", l_warn);
  setGlobalFn(L, "getgenv", l_getgenv);
  setGlobalFn(L, "getfenv", l_getfenv);
  setGlobalFn(L, "setfenv", l_setfenv);

  lua_newtable(L);
  lua_pushcfunction(L, l_task_call, "task.spawn"); lua_setfield(L, -2, "spawn");
  lua_pushcfunction(L, l_task_call, "task.defer"); lua_setfield(L, -2, "defer");
  lua_pushcfunction(L, l_task_call, "task.delay"); lua_setfield(L, -2, "delay");
  lua_pushcfunction(L, l_task_wait, "task.wait");  lua_setfield(L, -2, "wait");
  lua_pushcfunction(L, l_task_nop, "task.cancel");  lua_setfield(L, -2, "cancel");
  lua_setglobal(L, "task");

  lua_callbacks(L)->interrupt = onInterrupt;
  g_L = L;
  return true;
}

}  // namespace

void initialize() {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (!g_L) buildVM();
}

void load(const std::string& hash, const std::string& source) {
  if (hash.empty()) return;
  std::lock_guard<std::mutex> lock(g_mutex);
  g_scripts[hash] = source;
}

Result execute(const std::string& hash) {
  const auto start = std::chrono::steady_clock::now();
  auto elapsed = [&]() {
    return static_cast<uint32_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
                                     std::chrono::steady_clock::now() - start)
                                     .count());
  };

  std::lock_guard<std::mutex> lock(g_mutex);
  if (!g_L) buildVM();
  if (!g_L) return {false, "luau vm unavailable", "", elapsed()};

  auto it = g_scripts.find(hash);
  if (it == g_scripts.end()) return {false, "script not loaded", "", elapsed()};

  RunCtx ctx;
  ctx.deadline = start + std::chrono::milliseconds(kTimeoutMs);
  lua_callbacks(g_L)->userdata = &ctx;

  std::string bytecode;
  try {
    Luau::CompileOptions options{};
    bytecode = Luau::compile(it->second, options);
  } catch (const std::exception& e) {
    lua_callbacks(g_L)->userdata = nullptr;
    return {false, e.what(), "", elapsed()};
  } catch (...) {
    lua_callbacks(g_L)->userdata = nullptr;
    return {false, "compile failed", "", elapsed()};
  }

  const std::string chunk = "=onyx:" + hash.substr(0, 8);
  if (luau_load(g_L, chunk.c_str(), bytecode.data(), bytecode.size(), 0) != 0) {
    const char* err = lua_tostring(g_L, -1);
    std::string message = err ? err : "load failed";
    lua_pop(g_L, 1);
    lua_callbacks(g_L)->userdata = nullptr;
    return {false, message, "", elapsed()};
  }

  Result result;
  if (lua_pcall(g_L, 0, 0, 0) != 0) {
    const char* err = lua_tostring(g_L, -1);
    result.ok = false;
    result.error = err ? err : "runtime error";
    lua_pop(g_L, 1);
  } else {
    result.ok = true;
  }
  if (ctx.timedOut) {
    result.ok = false;
    result.error = "execution timed out after " + std::to_string(kTimeoutMs) + " ms";
  }
  result.output = ctx.out;
  result.durationMs = elapsed();
  lua_callbacks(g_L)->userdata = nullptr;
  return result;
}

void shutdown() {
  std::lock_guard<std::mutex> lock(g_mutex);
  g_scripts.clear();
  if (g_L) {
    lua_close(g_L);
    g_L = nullptr;
  }
}

std::string describeClient() {
  std::lock_guard<std::mutex> lock(g_mutex);
  const char* state = g_L ? "attached" : "waiting";
  return std::string("\"status\":\"") + state +
         "\",\"placeName\":null,\"universeId\":null,\"playerName\":null,"
         "\"version\":\"" ONYX_CLIENT_VERSION "\"";
}

std::string clientVersion() { return ONYX_CLIENT_VERSION; }

}  // namespace onyx::executor
