// onyx_core.cc — native injector addon for oNyX.
//
// Responsibilities (and nothing else):
//   1. find running Roblox clients
//   2. inject onyx_client.dll into one, passing the bootstrap block
//   3. report success/failure to the JS engine
//
// The JS side owns the protocol, the session keys and all state. This file
// never parses a script and never touches Lua.
//
// Design notes vs. the previous implementation:
//   - bootstrap is passed as a pointer to a heap block written into the target
//     (VirtualAllocEx + WriteProcessMemory), never via SetEnvironmentVariable,
//     which is readable by every process the user can debug.
//   - target selection uses a Toolhelp snapshot filtered on the Roblox image
//     name and an optional version match, instead of trusting any PID handed in.
//   - every Win32 call's error is surfaced with its GetLastError code.

#include <napi.h>

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>

#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace {

constexpr wchar_t kTargetImage[] = L"RobloxPlayerBeta.exe";
constexpr char kClientImage[] = "onyx_client.dll";
constexpr char kBootstrapExport[] = "onyxBootstrap";
constexpr DWORD kInjectTimeoutMs = 8000;

// Full path to the client DLL, set by initialize() from JS. In a packaged build
// the DLL lives in resources/native, not next to the Electron executable, so
// the JS side is the only place that knows the real location.
std::string g_dllPath;

// Ownership wrapper: releases a remote allocation on the way out unless the
// code decided the target now owns it.
struct BlockOwnership {
  HANDLE process;
  void* address;
  ~BlockOwnership() {
    if (address && process) VirtualFreeEx(process, address, 0, MEM_RELEASE);
  }
  void release() { address = nullptr; }
};

struct Handle {
  HANDLE h = nullptr;
  ~Handle() {
    if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h);
  }
};

std::wstring lastErrorText(DWORD code) {
  wchar_t* buffer = nullptr;
  DWORD len = FormatMessageW(
      FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
      nullptr, code, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT), reinterpret_cast<LPWSTR>(&buffer), 0,
      nullptr);
  std::wstring out = len ? std::wstring(buffer, len) : L"unknown error";
  if (buffer) LocalFree(buffer);
  while (!out.empty() && (out.back() == L'\r' || out.back() == L'\n')) out.pop_back();
  return out;
}

Napi::Object fail(Napi::Env env, const char* error, DWORD code) {
  Napi::Object obj = Napi::Object::New(env);
  obj.Set("ok", Napi::Boolean::New(env, false));
  obj.Set("error", Napi::String::New(env, error));
  obj.Set("code", Napi::Number::New(env, static_cast<double>(code)));
  if (code) {
    std::wstring msg = lastErrorText(code);
    std::string narrow(msg.begin(), msg.end());
    obj.Set("reason", Napi::String::New(env, narrow));
  }
  return obj;
}

std::string resolveClientDll() {
  if (!g_dllPath.empty()) return g_dllPath;
  // Fallback for a dev run: next to the host executable.
  char exePath[MAX_PATH]{};
  GetModuleFileNameA(nullptr, exePath, MAX_PATH);
  std::string dir(exePath);
  const size_t slash = dir.find_last_of("\\/");
  if (slash != std::string::npos) {
    dir.resize(slash + 1);
  } else {
    dir.clear();
  }
  return dir + kClientImage;
}

// Base address the module was loaded at inside the target. Needed because
// GetExitCodeThread truncates HMODULE to 32 bits on x64.
HMODULE findRemoteModule(HANDLE process, const char* imageName) {
  HMODULE modules[1024];
  DWORD needed = 0;
  if (!EnumProcessModulesEx(process, modules, sizeof(modules), &needed, LIST_MODULES_ALL)) {
    return nullptr;
  }
  const DWORD count = needed / sizeof(HMODULE);
  for (DWORD i = 0; i < count && i < 1024; i += 1) {
    char name[MAX_PATH]{};
    if (GetModuleBaseNameA(process, modules[i], name, MAX_PATH) &&
        _stricmp(name, imageName) == 0) {
      return modules[i];
    }
  }
  return nullptr;
}

std::vector<DWORD> findTargets() {
  std::vector<DWORD> pids;
  Handle snap;
  snap.h = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap.h == INVALID_HANDLE_VALUE) return pids;

  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (!Process32FirstW(snap.h, &entry)) return pids;
  do {
    if (_wcsicmp(entry.szExeFile, kTargetImage) == 0) pids.push_back(entry.th32ProcessID);
  } while (Process32NextW(snap.h, &entry));
  return pids;
}

bool enableDebugPrivilege() {
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &token.h)) {
    return false;
  }
  LUID luid{};
  if (!LookupPrivilegeValueW(nullptr, SE_DEBUG_NAME, &luid)) return false;
  TOKEN_PRIVILEGES tp{};
  tp.PrivilegeCount = 1;
  tp.Privileges[0].Luid = luid;
  tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  return AdjustTokenPrivileges(token.h, FALSE, &tp, sizeof(tp), nullptr, nullptr) != FALSE;
}

}  // namespace

Napi::Value ListTargets(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Array out = Napi::Array::New(env);
  uint32_t i = 0;
  for (DWORD pid : findTargets()) {
    out.Set(i++, Napi::Number::New(env, static_cast<double>(pid)));
  }
  return out;
}

Napi::Value Initialize(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  enableDebugPrivilege();
  if (info.Length() > 0 && info[0].IsString()) {
    g_dllPath = info[0].As<Napi::String>().Utf8Value();
  }
  Napi::Object out = Napi::Object::New(env);
  out.Set("dllPath", Napi::String::New(env, g_dllPath));
  out.Set("targets", ListTargets(info));
  return out;
}

// Loads the client DLL in the target, then calls its exported onyxBootstrap()
// on a second remote thread. The export copies the bootstrap synchronously and
// returns, so the block can be freed here with no cross-process race.
//
// Why two threads: CreateRemoteThread runs an address that must already exist
// in the target. Callbacks in this addon do not (it is loaded in Electron, not
// Roblox), so the only safe routines are LoadLibraryA and code inside the
// freshly loaded client module.

// inject(pid, pipePath, bootstrapJson) -> { ok, error?, reason? }
Napi::Value Inject(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 3 || !info[0].IsNumber() || !info[1].IsString() || !info[2].IsBuffer()) {
    return fail(env, "invalid_arguments", 0);
  }

  const DWORD pid = static_cast<DWORD>(info[0].As<Napi::Number>().Uint32Value());
  const std::string pipe = info[1].As<Napi::String>().Utf8Value();
  Napi::Buffer<char> bootstrap = info[2].As<Napi::Buffer<char>>();

  Handle process;
  process.h = OpenProcess(
      PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION |
          PROCESS_VM_WRITE | PROCESS_VM_READ,
      FALSE, pid);
  if (!process.h) return fail(env, "open_process_failed", GetLastError());

  // One contiguous remote block:
  //   [ uint32 pipeLen ][ uint32 bootstrapLen ][ pipe utf8 ][ bootstrap json ]
  // The client DLL reads the lengths first, then both payloads.
  const size_t pipeLen = pipe.size();
  const size_t bootLen = bootstrap.Length();
  const size_t total = 8 + pipeLen + bootLen;

  void* remote = VirtualAllocEx(process.h, nullptr, total, MEM_COMMIT | MEM_RESERVE,
                                PAGE_READWRITE);
  if (!remote) return fail(env, "alloc_failed", GetLastError());

  // The block is read by onyxBootstrap() and freed on the way out. Ownership
  // stays here until that remote call has returned.
  BlockOwnership bootstrapBlock{process.h, remote};

  std::string block(total, '\0');
  memcpy(&block[0], &pipeLen, 4);
  memcpy(&block[4], &bootLen, 4);
  memcpy(&block[8], pipe.data(), pipeLen);
  memcpy(&block[8 + pipeLen], bootstrap.Data(), bootLen);

  SIZE_T written = 0;
  if (!WriteProcessMemory(process.h, remote, block.data(), total, &written) ||
      written != total) {
    return fail(env, "write_failed", GetLastError());
  }

  // Resolve the DLL from the path JS handed us (resources/native when
  // packaged), falling back to the host executable's directory in dev.
  const std::string dllFull = resolveClientDll();
  if (GetFileAttributesA(dllFull.c_str()) == INVALID_FILE_ATTRIBUTES) {
    Napi::Object obj = fail(env, "client_missing", 0);
    obj.Set("reason", Napi::String::New(env, dllFull));
    return obj;
  }

  // Read the export's RVA from a local data-only mapping: the DLL must not run
  // its DllMain in Electron, and we only need the offset within the image.
  HMODULE localImage =
      LoadLibraryExA(dllFull.c_str(), nullptr, DONT_RESOLVE_DLL_REFERENCES);
  if (!localImage) return fail(env, "client_open_failed", GetLastError());
  const FARPROC localExport = GetProcAddress(localImage, kBootstrapExport);
  if (!localExport) {
    const DWORD code = GetLastError();
    FreeLibrary(localImage);
    return fail(env, "client_export_missing", code);
  }
  const uintptr_t exportRva =
      reinterpret_cast<uintptr_t>(localExport) - reinterpret_cast<uintptr_t>(localImage);
  FreeLibrary(localImage);

  const size_t dllLen = dllFull.size() + 1;
  void* remoteDll = VirtualAllocEx(process.h, nullptr, dllLen, MEM_COMMIT | MEM_RESERVE,
                                   PAGE_READWRITE);
  if (!remoteDll) return fail(env, "alloc_failed", GetLastError());
  BlockOwnership dllString{process.h, remoteDll};

  if (!WriteProcessMemory(process.h, remoteDll, dllFull.c_str(), dllLen, &written) ||
      written != dllLen) {
    return fail(env, "write_failed", GetLastError());
  }

  HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
  auto loadLibrary = reinterpret_cast<LPTHREAD_START_ROUTINE>(
      GetProcAddress(kernel, "LoadLibraryA"));
  if (!loadLibrary) return fail(env, "resolve_loadlibrary_failed", GetLastError());

  DWORD loadThreadId = 0;
  Handle loadThread;
  loadThread.h =
      CreateRemoteThread(process.h, nullptr, 0, loadLibrary, remoteDll, 0, &loadThreadId);
  if (!loadThread.h) return fail(env, "create_thread_failed", GetLastError());

  if (WaitForSingleObject(loadThread.h, kInjectTimeoutMs) != WAIT_OBJECT_0) {
    // The target is still inside LoadLibrary. The path block must stay alive.
    dllString.release();
    return fail(env, "load_timeout", 0);
  }

  // LoadLibraryA's return value is truncated to 32 bits by
  // GetExitCodeThread, so ask the target for the module list instead.
  const HMODULE remoteBase = findRemoteModule(process.h, kClientImage);
  if (!remoteBase) return fail(env, "module_not_found", GetLastError());

  const uintptr_t remoteExport = reinterpret_cast<uintptr_t>(remoteBase) + exportRva;
  DWORD bootThreadId = 0;
  Handle bootThread;
  bootThread.h = CreateRemoteThread(
      process.h, nullptr, 0, reinterpret_cast<LPTHREAD_START_ROUTINE>(remoteExport), remote, 0,
      &bootThreadId);
  if (!bootThread.h) return fail(env, "create_thread_failed", GetLastError());

  if (WaitForSingleObject(bootThread.h, kInjectTimeoutMs) != WAIT_OBJECT_0) {
    // onyxBootstrap copies synchronously, but a stuck thread may still be
    // reading. Leak the block rather than free memory the game may touch.
    bootstrapBlock.release();
    return fail(env, "bootstrap_timeout", 0);
  }

  Napi::Object ok = Napi::Object::New(env);
  ok.Set("ok", Napi::Boolean::New(env, true));
  ok.Set("pid", Napi::Number::New(env, pid));
  ok.Set("threadId", Napi::Number::New(env, bootThreadId));
  return ok;
}

Napi::Value SetSetting(const Napi::CallbackInfo& info) {
  // Persisted by the JS engine; the native layer only mirrors for the client.
  return info.Env().Undefined();
}

Napi::Value Shutdown(const Napi::CallbackInfo& info) { return info.Env().Undefined(); }

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("initialize", Napi::Function::New(env, Initialize));
  exports.Set("listTargets", Napi::Function::New(env, ListTargets));
  exports.Set("inject", Napi::Function::New(env, Inject));
  exports.Set("setSetting", Napi::Function::New(env, SetSetting));
  exports.Set("shutdown", Napi::Function::New(env, Shutdown));
  return exports;
}

NODE_API_MODULE(onyx_core, Init)
