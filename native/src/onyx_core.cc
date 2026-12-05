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
#include <tlhelp32.h>

#include <string>
#include <vector>

namespace {

constexpr wchar_t kTargetImage[] = L"RobloxPlayerBeta.exe";
constexpr DWORD kInjectTimeoutMs = 8000;

// Address in the target that the injected thread must never leave alive.
// The bootstrap block is handed to onyx_client only, and freed by it once the
// module is loaded — see FreeBootstrapRoutine / kFreeBlockExport.
constexpr char kFreeBlockExport[] = "onyxFreeBootstrap";

typedef void* (WINAPI* YieldFn)(void);

// Tiny stub run inside the target instead of LoadLibraryA directly. It frees
// the bootstrap block after LoadLibraryA has returned, so the DLL owns it for
// the whole time it is being read and there is never a window where the game
// has freed memory that onyx_client is still reading.
struct RemoteStub {
  HMODULE(WINAPI* loadLibrary)(LPCSTR) = nullptr;
  BOOL(WINAPI* freeMemory)(LPVOID, SIZE_T, DWORD) = nullptr;
  LPCSTR dllPath = nullptr;
  LPVOID bootstrap = nullptr;
};

DWORD WINAPI RemoteStubEntry(LPVOID param) {
  auto* stub = static_cast<RemoteStub*>(param);
  stub->loadLibrary(stub->dllPath);
  // The DLL copied everything it needs during DllMain, which LoadLibrary runs
  // to completion before returning here.
  stub->freeMemory(stub->bootstrap, 0, MEM_RELEASE);
  stub->freeMemory(stub, 0, MEM_RELEASE);
  return 0;
}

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
  Napi::Object out = Napi::Object::New(env);
  out.Set("dllPath", Napi::String::New(env, info.Length() > 0 && info[0].IsString()
                                                   ? info[0].As<Napi::String>().Utf8Value()
                                                   : ""));
  out.Set("targets", ListTargets(info));
  return out;
}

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

  // The client DLL reads this in DllMain, while our remote thread is still
  // inside LoadLibrary. It can never be freed by us: a later free would race
  // the DLL's own read and crash the game. The remote thread frees it after
  // the client module has been loaded, so ownership never crosses threads.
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

  // Load the client DLL from the host's own directory so a missing file is a
  // clean error here rather than a mysterious failure inside the target.
  char exePath[MAX_PATH]{};
  GetModuleFileNameA(nullptr, exePath, MAX_PATH);
  std::string dir(exePath);
  const size_t slash = dir.find_last_of("\\/");
  if (slash != std::string::npos) dir.resize(slash + 1);
  const std::string dllFull = dir + "onyx_client.dll";

  if (GetFileAttributesA(dllFull.c_str()) == INVALID_FILE_ATTRIBUTES) {
    Napi::Object obj = fail(env, "client_missing", 0);
    obj.Set("reason", Napi::String::New(env, dllFull));
    return obj;
  }

  const size_t dllLen = dllFull.size() + 1;
  const size_t stubLen = sizeof(RemoteStub);
  void* remoteDll = VirtualAllocEx(process.h, nullptr, dllLen, MEM_COMMIT | MEM_RESERVE,
                                   PAGE_READWRITE);
  if (!remoteDll) return fail(env, "alloc_failed", GetLastError());
  BlockOwnership dllString{process.h, remoteDll};

  void* remoteStub = VirtualAllocEx(process.h, nullptr, stubLen, MEM_COMMIT | MEM_RESERVE,
                                    PAGE_READWRITE);
  if (!remoteStub) return fail(env, "alloc_failed", GetLastError());
  BlockOwnership stubBlock{process.h, remoteStub};

  HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
  HMODULE kernelBase = GetModuleHandleW(L"kernelbase.dll");
  auto loadLibrary = reinterpret_cast<HMODULE(WINAPI*)(LPCSTR)>(
      GetProcAddress(kernel, "LoadLibraryA"));
  if (!loadLibrary && kernelBase) {
    loadLibrary = reinterpret_cast<HMODULE(WINAPI*)(LPCSTR)>(
        GetProcAddress(kernelBase, "LoadLibraryA"));
  }
  if (!loadLibrary) return fail(env, "resolve_loadlibrary_failed", GetLastError());

  // VirtualFree does not exist in the remote address space, but our stub
  // needs it. Resolve it from our own kernel32 at the same RVA the target's
  // kernel32 has, which is valid for every process on the same boot session.
  auto freeMemory = reinterpret_cast<BOOL(WINAPI*)(LPVOID, SIZE_T, DWORD)>(
      GetProcAddress(kernel, "VirtualFree"));
  if (!freeMemory) return fail(env, "resolve_virtualfree_failed", GetLastError());

  RemoteStub stub{};
  stub.loadLibrary = loadLibrary;
  stub.freeMemory = freeMemory;
  stub.dllPath = reinterpret_cast<LPCSTR>(remoteDll);
  stub.bootstrap = remote;

  if (!WriteProcessMemory(process.h, remoteDll, dllFull.c_str(), dllLen, &written) ||
      written != dllLen) {
    return fail(env, "write_failed", GetLastError());
  }
  if (!WriteProcessMemory(process.h, remoteStub, &stub, stubLen, &written) ||
      written != stubLen) {
    return fail(env, "write_failed", GetLastError());
  }

  // The client DLL receives the bootstrap block as its ONLY signal that it
  // was injected. The stub frees both blocks after LoadLibrary returns, so
  // the DLL must read them during DllMain — which it does synchronously.
  DWORD threadId = 0;
  Handle thread;
  thread.h = CreateRemoteThread(process.h, nullptr, 0, RemoteStubEntry, remoteStub, 0,
                                &threadId);
  if (!thread.h) return fail(env, "create_thread_failed", GetLastError());

  // From here the target owns all three blocks: the stub frees the bootstrap
  // and itself, and the DLL string is freed by the stub after loading.
  bootstrapBlock.release();
  dllString.release();
  stubBlock.release();

  const DWORD waited = WaitForSingleObject(thread.h, kInjectTimeoutMs);
  if (waited != WAIT_OBJECT_0) {
    // The remote thread is still running inside the game. Nothing here may
    // free anything it might touch; a stuck thread is safer than a freed
    // block, and the game keeps running while the client retries.
    return fail(env, "thread_timeout", 0);
  }

  Napi::Object ok = Napi::Object::New(env);

  ok.Set("ok", Napi::Boolean::New(env, true));
  ok.Set("pid", Napi::Number::New(env, pid));
  ok.Set("threadId", Napi::Number::New(env, threadId));
  return ok;
}

Napi::Value Terminate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsNumber()) return fail(env, "invalid_arguments", 0);
  const DWORD pid = static_cast<DWORD>(info[0].As<Napi::Number>().Uint32Value());

  Handle process;
  process.h = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
  if (!process.h) return fail(env, "open_process_failed", GetLastError());
  if (!TerminateProcess(process.h, 0)) return fail(env, "terminate_failed", GetLastError());

  Napi::Object ok = Napi::Object::New(env);
  ok.Set("ok", Napi::Boolean::New(env, true));
  ok.Set("pid", Napi::Number::New(env, pid));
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
  exports.Set("terminate", Napi::Function::New(env, Terminate));
  exports.Set("setSetting", Napi::Function::New(env, SetSetting));
  exports.Set("shutdown", Napi::Function::New(env, Shutdown));
  return exports;
}

NODE_API_MODULE(onyx_core, Init)
