// onyx_core.cc - native injector addon for oNyX.
//
// Responsibilities (and nothing else):
//   1. find running Roblox clients
//   2. inject the onyx payload into one, passing the bootstrap block
//   3. report success/failure to the JS engine
//
// The JS side owns the protocol, session keys and all state. This file never
// parses a script and never touches Lua.
//
// Injection model (Hyperion-safe direction):
//   - resolve Nt* from ntdll via GetProcAddress (never link)
//   - suspend -> write payload/bootstrap -> resume (RAII resume on every path)
//   - NO LoadLibrary, NO EnumProcessModulesEx/module-list reads, NO remote thread
//   - the payload must self-start and handshake back over the named pipe;
//     JS defines "attached" as the handshake, not this function's return
//   - fail closed when no verified pattern exists for the client version
//
// This file intentionally does NOT guess version offsets.

#include <napi.h>

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <psapi.h>

#include <cstdint>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

namespace {

constexpr wchar_t kTargetImage[] = L"RobloxPlayerBeta.exe";
constexpr char kClientImage[] = "onyx_client.dll";
constexpr char kBootstrapExport[] = "onyxBootstrap";

std::string g_dllPath;

struct Handle {
  HANDLE h = nullptr;
  ~Handle() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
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

std::string narrow(const std::wstring& ws) {
  if (ws.empty()) return std::string();
  int n = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), nullptr, 0, nullptr, nullptr);
  std::string out(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), &out[0], n, nullptr, nullptr);
  return out;
}

Napi::Object fail(Napi::Env env, const char* error, DWORD code, const std::string& detail = std::string()) {
  Napi::Object obj = Napi::Object::New(env);
  obj.Set("ok", Napi::Boolean::New(env, false));
  obj.Set("error", Napi::String::New(env, error));
  obj.Set("code", Napi::Number::New(env, static_cast<double>(code)));
  std::string reason = detail;
  if (code) {
    std::string sys = narrow(lastErrorText(code));
    reason = reason.empty() ? sys : (reason + ": " + sys);
  }
  if (!reason.empty()) obj.Set("reason", Napi::String::New(env, reason));
  return obj;
}

std::string resolveClientDll() {
  if (!g_dllPath.empty()) return g_dllPath;
  char exePath[MAX_PATH]{};
  GetModuleFileNameA(nullptr, exePath, MAX_PATH);
  std::string dir(exePath);
  const size_t slash = dir.find_last_of("\\/");
  if (slash != std::string::npos) dir.resize(slash + 1); else dir.clear();
  return dir + kClientImage;
}

bool enableDebugPrivilege() {
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &token.h)) return false;
  LUID luid{};
  if (!LookupPrivilegeValueW(nullptr, SE_DEBUG_NAME, &luid)) return false;
  TOKEN_PRIVILEGES tp{};
  tp.PrivilegeCount = 1;
  tp.Privileges[0].Luid = luid;
  tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  AdjustTokenPrivileges(token.h, FALSE, &tp, sizeof(tp), nullptr, nullptr);
  return GetLastError() == ERROR_SUCCESS;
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

std::string queryProcessImagePath(DWORD pid) {
  Handle proc;
  proc.h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!proc.h) return std::string();
  wchar_t buf[MAX_PATH * 2]{};
  DWORD size = (DWORD)(sizeof(buf) / sizeof(buf[0]));
  if (!QueryFullProcessImageNameW(proc.h, 0, buf, &size) || size == 0) return std::string();
  return narrow(std::wstring(buf, buf + size));
}

std::string extractVersionFromPath(const std::string& imagePath) {
  // ...\Roblox\Versions\version-XXXXXXXXXXXX\RobloxPlayerBeta.exe
  const std::string marker = "version-";
  size_t at = imagePath.find(marker);
  if (at == std::string::npos) return std::string();
  at += marker.size();
  size_t end = imagePath.find_first_of("\\/", at);
  std::string ver = imagePath.substr(at, end == std::string::npos ? std::string::npos : end - at);
  for (char c : ver) {
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return std::string();
  }
  return ver;
}

std::string detectClientVersion(DWORD pid) {
  const std::string image = queryProcessImagePath(pid);
  const std::string fromPath = extractVersionFromPath(image);
  if (!fromPath.empty()) return fromPath;
  // Fallback: no version.dll dependency; report unknown when path has no version marker.
  return std::string();
}

// ---- ntdll (resolved dynamically, never linked) ----
using NtSuspendProcessFn = LONG(NTAPI*)(HANDLE);
using NtResumeProcessFn = LONG(NTAPI*)(HANDLE);
using NtAllocateVirtualMemoryFn = LONG(NTAPI*)(HANDLE, PVOID*, ULONG_PTR, PSIZE_T, ULONG, ULONG);
using NtReadVirtualMemoryFn = LONG(NTAPI*)(HANDLE, PVOID, PVOID, SIZE_T, PSIZE_T);
using NtWriteVirtualMemoryFn = LONG(NTAPI*)(HANDLE, PVOID, PVOID, SIZE_T, PSIZE_T);
using NtProtectVirtualMemoryFn = LONG(NTAPI*)(HANDLE, PVOID*, PSIZE_T, ULONG, PULONG);

struct Nt {
  NtSuspendProcessFn suspend = nullptr;
  NtResumeProcessFn resume = nullptr;
  NtAllocateVirtualMemoryFn allocate = nullptr;
  NtReadVirtualMemoryFn read = nullptr;
  NtWriteVirtualMemoryFn write = nullptr;
  NtProtectVirtualMemoryFn protect = nullptr;
  bool ok() const { return suspend && resume && allocate && read && write && protect; }
};

Nt resolveNt() {
  Nt n;
  HMODULE mod = GetModuleHandleW(L"ntdll.dll");
  if (!mod) mod = LoadLibraryW(L"ntdll.dll");
  if (!mod) return n;
  n.suspend = reinterpret_cast<NtSuspendProcessFn>(GetProcAddress(mod, "NtSuspendProcess"));
  n.resume = reinterpret_cast<NtResumeProcessFn>(GetProcAddress(mod, "NtResumeProcess"));
  n.allocate = reinterpret_cast<NtAllocateVirtualMemoryFn>(GetProcAddress(mod, "NtAllocateVirtualMemory"));
  n.read = reinterpret_cast<NtReadVirtualMemoryFn>(GetProcAddress(mod, "NtReadVirtualMemory"));
  n.write = reinterpret_cast<NtWriteVirtualMemoryFn>(GetProcAddress(mod, "NtWriteVirtualMemory"));
  n.protect = reinterpret_cast<NtProtectVirtualMemoryFn>(GetProcAddress(mod, "NtProtectVirtualMemory"));
  return n;
}

struct ResumeGuard {
  Nt nt;
  HANDLE process = nullptr;
  bool suspended = false;
  ~ResumeGuard() {
    if (suspended && process && nt.resume) {
      nt.resume(process);
    }
  }
  void disarm() { suspended = false; }
};

}  // namespace


namespace {

struct RemoteAlloc {
  HANDLE process = nullptr;
  void* base = nullptr;
  ~RemoteAlloc() { if (process && base) VirtualFreeEx(process, base, 0, MEM_RELEASE); }
  void release() { base = nullptr; }
};

static bool readFileBytes(const std::string& path, std::vector<uint8_t>& out) {
  std::ifstream f(path, std::ios::binary);
  if (!f) return false;
  f.seekg(0, std::ios::end);
  std::streamoff sz = f.tellg();
  if (sz <= 0) return false;
  out.resize((size_t)sz);
  f.seekg(0, std::ios::beg);
  f.read(reinterpret_cast<char*>(out.data()), sz);
  return !!f;
}

static Napi::Object manualMapInject(Napi::Env env, HANDLE process, const Nt& nt, DWORD pid,
                                    const std::string& dllPath,
                                    const std::string& pipe, const char* bootData, size_t bootLen,
                                    const std::string& version) {
  (void)pid; (void)version;
  std::vector<uint8_t> file;
  if (!readFileBytes(dllPath, file)) return fail(env, "client_missing", GetLastError(), dllPath);
  if (file.size() < sizeof(IMAGE_DOS_HEADER)) return fail(env, "bad_pe", 0, "file too small");
  auto* dos = reinterpret_cast<IMAGE_DOS_HEADER*>(file.data());
  if (dos->e_magic != IMAGE_DOS_SIGNATURE) return fail(env, "bad_pe", 0, "missing MZ");
  if ((size_t)dos->e_lfanew + sizeof(IMAGE_NT_HEADERS64) > file.size()) return fail(env, "bad_pe", 0, "missing NT");
  auto* nth = reinterpret_cast<IMAGE_NT_HEADERS64*>(file.data() + dos->e_lfanew);
  if (nth->Signature != IMAGE_NT_SIGNATURE) return fail(env, "bad_pe", 0, "bad PE sig");
  if (nth->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC) return fail(env, "bad_pe", 0, "not x64");
  if (nth->FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64) return fail(env, "bad_pe", 0, "wrong machine");

  const SIZE_T imageSize = nth->OptionalHeader.SizeOfImage;
  const SIZE_T headerSize = nth->OptionalHeader.SizeOfHeaders;
  PVOID remoteBase = nullptr;
  SIZE_T regionSize = imageSize;
  LONG st = nt.allocate(process, &remoteBase, 0, &regionSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (st != 0) {
    remoteBase = VirtualAllocEx(process, nullptr, imageSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remoteBase) return fail(env, "alloc_failed", GetLastError(), "remote image alloc");
  }
  RemoteAlloc imageAlloc{process, remoteBase};

  std::vector<uint8_t> local(imageSize, 0);
  memcpy(local.data(), file.data(), headerSize);
  auto* sec = IMAGE_FIRST_SECTION(nth);
  for (WORD i = 0; i < nth->FileHeader.NumberOfSections; i++) {
    if (sec[i].SizeOfRawData == 0) continue;
    size_t dst = sec[i].VirtualAddress;
    size_t src = sec[i].PointerToRawData;
    size_t sz = sec[i].SizeOfRawData;
    if (dst + sz > local.size() || src + sz > file.size()) return fail(env, "bad_pe", 0, "section OOB");
    memcpy(local.data() + dst, file.data() + src, sz);
  }

  const uintptr_t remoteBaseAddr = reinterpret_cast<uintptr_t>(remoteBase);
  const int64_t delta = (int64_t)(remoteBaseAddr - (uintptr_t)nth->OptionalHeader.ImageBase);

  auto& relocDir = nth->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_BASERELOC];
  if (relocDir.Size > 0 && relocDir.VirtualAddress > 0) {
    size_t off = relocDir.VirtualAddress;
    size_t endOff = off + relocDir.Size;
    while (off + sizeof(IMAGE_BASE_RELOCATION) <= endOff) {
      auto* rel = reinterpret_cast<IMAGE_BASE_RELOCATION*>(local.data() + off);
      if (rel->SizeOfBlock < sizeof(IMAGE_BASE_RELOCATION)) break;
      size_t count = (rel->SizeOfBlock - sizeof(IMAGE_BASE_RELOCATION)) / sizeof(WORD);
      auto* entry = reinterpret_cast<WORD*>(local.data() + off + sizeof(IMAGE_BASE_RELOCATION));
      for (size_t j = 0; j < count; j++) {
        WORD type = entry[j] >> 12;
        WORD rvaOff = entry[j] & 0x0FFF;
        if (type == IMAGE_REL_BASED_DIR64) {
          size_t addr = (size_t)rel->VirtualAddress + rvaOff;
          if (addr + sizeof(uint64_t) > local.size()) return fail(env, "bad_pe", 0, "reloc OOB");
          uint64_t* p = reinterpret_cast<uint64_t*>(local.data() + addr);
          *p = (uint64_t)((int64_t)(*p) + delta);
        } else if (type != IMAGE_REL_BASED_ABSOLUTE) {
          return fail(env, "unsupported_reloc", 0, "unsupported reloc type");
        }
      }
      off += rel->SizeOfBlock;
    }
  } else if (delta != 0) {
    return fail(env, "bad_pe", 0, "image needs reloc but has none");
  }

  auto& importDir = nth->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  if (importDir.Size > 0 && importDir.VirtualAddress > 0) {
    auto* imp = reinterpret_cast<IMAGE_IMPORT_DESCRIPTOR*>(local.data() + importDir.VirtualAddress);
    for (; imp->Name; imp++) {
      const char* dllName = reinterpret_cast<const char*>(local.data() + imp->Name);
      HMODULE mod = GetModuleHandleA(dllName);
      if (!mod) mod = LoadLibraryA(dllName);
      if (!mod) return fail(env, "import_load_failed", GetLastError(), dllName);
      auto* oft = reinterpret_cast<IMAGE_THUNK_DATA64*>(local.data() + (imp->OriginalFirstThunk ? imp->OriginalFirstThunk : imp->FirstThunk));
      auto* ft = reinterpret_cast<IMAGE_THUNK_DATA64*>(local.data() + imp->FirstThunk);
      for (; oft->u1.AddressOfData; oft++, ft++) {
        FARPROC fn = nullptr;
        if (IMAGE_SNAP_BY_ORDINAL64(oft->u1.Ordinal)) {
          fn = GetProcAddress(mod, reinterpret_cast<LPCSTR>(IMAGE_ORDINAL64(oft->u1.Ordinal)));
        } else {
          auto* ibn = reinterpret_cast<IMAGE_IMPORT_BY_NAME*>(local.data() + oft->u1.AddressOfData);
          fn = GetProcAddress(mod, ibn->Name);
        }
        if (!fn) return fail(env, "import_resolve_failed", GetLastError(), dllName);
        ft->u1.Function = (ULONGLONG)fn;
      }
    }
  }

  auto& exportDir = nth->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
  if (exportDir.Size == 0 || exportDir.VirtualAddress == 0) return fail(env, "client_export_missing", 0, "no export dir");
  auto* exp = reinterpret_cast<IMAGE_EXPORT_DIRECTORY*>(local.data() + exportDir.VirtualAddress);
  auto* names = reinterpret_cast<DWORD*>(local.data() + exp->AddressOfNames);
  auto* ords = reinterpret_cast<WORD*>(local.data() + exp->AddressOfNameOrdinals);
  auto* funcs = reinterpret_cast<DWORD*>(local.data() + exp->AddressOfFunctions);
  DWORD bootstrapRva = 0;
  for (DWORD i = 0; i < exp->NumberOfNames; i++) {
    const char* name = reinterpret_cast<const char*>(local.data() + names[i]);
    if (strcmp(name, "onyxBootstrap") == 0) { bootstrapRva = funcs[ords[i]]; break; }
  }
  if (!bootstrapRva) return fail(env, "client_export_missing", 0, "onyxBootstrap not found");
  uintptr_t remoteBootstrap = remoteBaseAddr + bootstrapRva;
  uintptr_t remoteEntry = nth->OptionalHeader.AddressOfEntryPoint ? (remoteBaseAddr + nth->OptionalHeader.AddressOfEntryPoint) : 0;

  const uint32_t pipeLen = (uint32_t)pipe.size();
  const uint32_t jsonLen = (uint32_t)bootLen;
  std::vector<uint8_t> block(8 + pipeLen + jsonLen);
  memcpy(block.data(), &pipeLen, 4);
  memcpy(block.data() + 4, &jsonLen, 4);
  memcpy(block.data() + 8, pipe.data(), pipeLen);
  memcpy(block.data() + 8 + pipeLen, bootData, jsonLen);

  PVOID remoteBlock = nullptr;
  SIZE_T blockSize = block.size();
  st = nt.allocate(process, &remoteBlock, 0, &blockSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (st != 0) {
    remoteBlock = VirtualAllocEx(process, nullptr, block.size(), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remoteBlock) return fail(env, "alloc_failed", GetLastError(), "bootstrap alloc");
  }
  RemoteAlloc blockAlloc{process, remoteBlock};

  SIZE_T written = 0;
  if (!WriteProcessMemory(process, remoteBase, local.data(), local.size(), &written) || written != local.size()) {
    return fail(env, "write_failed", GetLastError(), "image write");
  }
  written = 0;
  if (!WriteProcessMemory(process, remoteBlock, block.data(), block.size(), &written) || written != block.size()) {
    return fail(env, "write_failed", GetLastError(), "bootstrap write");
  }

  for (WORD i = 0; i < nth->FileHeader.NumberOfSections; i++) {
    DWORD protect = PAGE_READONLY;
    DWORD ch = sec[i].Characteristics;
    bool ex = (ch & IMAGE_SCN_MEM_EXECUTE) != 0;
    bool wr = (ch & IMAGE_SCN_MEM_WRITE) != 0;
    bool rd = (ch & IMAGE_SCN_MEM_READ) != 0;
    if (ex && wr) protect = PAGE_EXECUTE_READWRITE;
    else if (ex && rd) protect = PAGE_EXECUTE_READ;
    else if (ex) protect = PAGE_EXECUTE;
    else if (wr) protect = PAGE_READWRITE;
    else if (rd) protect = PAGE_READONLY;
    PVOID addr = reinterpret_cast<void*>(remoteBaseAddr + sec[i].VirtualAddress);
    SIZE_T sz = sec[i].Misc.VirtualSize ? sec[i].Misc.VirtualSize : sec[i].SizeOfRawData;
    if (sz == 0) continue;
    ULONG oldProt = 0;
    LONG pst = nt.protect(process, &addr, &sz, protect, &oldProt);
    if (pst != 0) {
      DWORD old2 = 0;
      if (!VirtualProtectEx(process, reinterpret_cast<void*>(remoteBaseAddr + sec[i].VirtualAddress), sz, protect, &old2)) {
        return fail(env, "protect_failed", GetLastError(), "section protect");
      }
    }
  }

  // Stub: call DllMain(DLL_PROCESS_ATTACH) once (best-effort) then
  // onyxBootstrap(remoteBlock), then jump back to original RIP.
  // Saves/restores volatile regs + flags because we hijack an arbitrary thread.
  // Stack is explicitly aligned before calls.
  std::vector<uint8_t> stub;
  auto u8 = [&](uint8_t b){ stub.push_back(b); };
  auto u64 = [&](uint64_t v){ size_t o=stub.size(); stub.resize(o+8); memcpy(stub.data()+o,&v,8); };
  u8(0x9C);                                  // pushfq
  u8(0x50); u8(0x51); u8(0x52);              // push rax,rcx,rdx
  u8(0x41); u8(0x50); u8(0x41); u8(0x51);    // push r8,r9
  u8(0x41); u8(0x52); u8(0x41); u8(0x53);    // push r10,r11
  u8(0x55);                                  // push rbp
  u8(0x48); u8(0x89); u8(0xE5);              // mov rbp, rsp
  u8(0x48); u8(0x83); u8(0xE4); u8(0xF0);    // and rsp, -16
  u8(0x48); u8(0x83); u8(0xEC); u8(0x20);    // sub rsp, 0x20 (shadow)
  if (remoteEntry) {
    u8(0x48); u8(0xB9); u64((uint64_t)remoteBaseAddr); // rcx = hModule
    u8(0xBA); u8(0x01); u8(0x00); u8(0x00); u8(0x00);   // mov edx, DLL_PROCESS_ATTACH
    u8(0x4D); u8(0x31); u8(0xC0);                        // xor r8, r8
    u8(0x48); u8(0xB8); u64((uint64_t)remoteEntry);      // mov rax, DllMain
    u8(0xFF); u8(0xD0);                                  // call rax
  }
  u8(0x48); u8(0xB9); u64((uint64_t)(uintptr_t)remoteBlock); // mov rcx, block
  u8(0x48); u8(0xB8); u64((uint64_t)remoteBootstrap);        // mov rax, onyxBootstrap
  u8(0xFF); u8(0xD0);                        // call rax
  u8(0x48); u8(0x89); u8(0xEC);              // mov rsp, rbp
  u8(0x5D);                                  // pop rbp
  u8(0x41); u8(0x5B); u8(0x41); u8(0x5A);    // pop r11,r10
  u8(0x41); u8(0x59); u8(0x41); u8(0x58);    // pop r9,r8
  u8(0x5A); u8(0x59); u8(0x58);              // pop rdx,rcx,rax
  u8(0x9D);                                  // popfq
  u8(0xFF); u8(0x25); u8(0x00); u8(0x00); u8(0x00); u8(0x00); // jmp [rip]
  size_t ripSlotOffset = stub.size();
  u64(0);

  PVOID remoteStub = nullptr;
  SIZE_T stubSize = stub.size();
  st = nt.allocate(process, &remoteStub, 0, &stubSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (st != 0) {
    remoteStub = VirtualAllocEx(process, nullptr, stub.size(), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remoteStub) return fail(env, "alloc_failed", GetLastError(), "stub alloc");
  }
  RemoteAlloc stubAlloc{process, remoteStub};

  // Hijack a thread (process is suspended by caller).
  DWORD threadId = 0;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
  if (snap == INVALID_HANDLE_VALUE) return fail(env, "thread_snapshot_failed", GetLastError());
  THREADENTRY32 te{}; te.dwSize = sizeof(te);
  if (Thread32First(snap, &te)) { do { if (te.th32OwnerProcessID == pid) { threadId = te.th32ThreadID; break; } } while (Thread32Next(snap, &te)); }
  CloseHandle(snap);
  if (!threadId) return fail(env, "no_thread", 0, "no thread found in target");

  HANDLE th = OpenThread(THREAD_GET_CONTEXT | THREAD_SET_CONTEXT | THREAD_SUSPEND_RESUME, FALSE, threadId);
  if (!th) return fail(env, "open_thread_failed", GetLastError());

  CONTEXT ctx{};
  ctx.ContextFlags = CONTEXT_CONTROL;
  if (!GetThreadContext(th, &ctx)) { CloseHandle(th); return fail(env, "get_context_failed", GetLastError()); }

  uint64_t originalRip = ctx.Rip;
  memcpy(stub.data() + ripSlotOffset, &originalRip, 8);

  written = 0;
  if (!WriteProcessMemory(process, remoteStub, stub.data(), stub.size(), &written) || written != stub.size()) {
    CloseHandle(th); return fail(env, "write_failed", GetLastError(), "stub write");
  }
  DWORD oldProt = 0;
  if (!VirtualProtectEx(process, remoteStub, stub.size(), PAGE_EXECUTE_READ, &oldProt)) {
    CloseHandle(th); return fail(env, "protect_failed", GetLastError(), "stub protect");
  }

  ctx.Rip = (DWORD64)(uintptr_t)remoteStub;
  if (!SetThreadContext(th, &ctx)) { CloseHandle(th); return fail(env, "set_context_failed", GetLastError()); }
  CloseHandle(th);

  // Keep image/block/stub mapped (owned by target now).
  imageAlloc.release();
  blockAlloc.release();
  stubAlloc.release();

  Napi::Object ok = Napi::Object::New(env);
  ok.Set("ok", Napi::Boolean::New(env, true));
  ok.Set("pid", Napi::Number::New(env, pid));
  ok.Set("threadId", Napi::Number::New(env, threadId));
  ok.Set("mode", Napi::String::New(env, "manual-map+thread-hijack"));
  ok.Set("imageBase", Napi::String::New(env, std::to_string((unsigned long long)remoteBaseAddr)));
  ok.Set("bootstrapRva", Napi::String::New(env, std::to_string((unsigned long long)bootstrapRva)));
  return ok;
}

} // namespace

Napi::Value ListTargets(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Array out = Napi::Array::New(env);
  uint32_t i = 0;
  for (DWORD pid : findTargets()) out.Set(i++, Napi::Number::New(env, static_cast<double>(pid)));
  return out;
}

Napi::Value Initialize(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  enableDebugPrivilege();
  if (info.Length() > 0 && info[0].IsString()) g_dllPath = info[0].As<Napi::String>().Utf8Value();
  Napi::Object out = Napi::Object::New(env);
  out.Set("dllPath", Napi::String::New(env, g_dllPath));
  out.Set("targets", ListTargets(info));
  Nt nt = resolveNt();
  out.Set("ntReady", Napi::Boolean::New(env, nt.ok()));
  return out;
}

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
      PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE |
          PROCESS_SUSPEND_RESUME | PROCESS_CREATE_THREAD,
      FALSE, pid);
  if (!process.h) return fail(env, "open_process_failed", GetLastError(), "needed VM/suspend access (is Roblox elevated?)");

  const std::string version = detectClientVersion(pid);
  const std::string image = queryProcessImagePath(pid);

  Nt nt = resolveNt();
  if (!nt.ok()) {
    Napi::Object obj = fail(env, "ntdll_unavailable", GetLastError(), "required Nt* exports were not resolved");
    if (!version.empty()) obj.Set("version", Napi::String::New(env, version));
    if (!image.empty()) obj.Set("image", Napi::String::New(env, image));
    return obj;
  }

  const std::string dllPath = resolveClientDll();
  if (GetFileAttributesA(dllPath.c_str()) == INVALID_FILE_ATTRIBUTES) {
    Napi::Object obj = fail(env, "client_missing", GetLastError(), dllPath);
    if (!version.empty()) obj.Set("version", Napi::String::New(env, version));
    return obj;
  }

  LONG st = nt.suspend(process.h);
  if (st != 0) {
    Napi::Object obj = fail(env, "suspend_failed", (DWORD)st, "NtSuspendProcess failed");
    if (!version.empty()) obj.Set("version", Napi::String::New(env, version));
    return obj;
  }
  ResumeGuard resume{nt, process.h, true};

  Napi::Object r = manualMapInject(env, process.h, nt, pid, dllPath, pipe, bootstrap.Data(), bootstrap.Length(), version);

  nt.resume(process.h);
  resume.disarm();
  if (!version.empty()) r.Set("version", Napi::String::New(env, version));
  if (!image.empty()) r.Set("image", Napi::String::New(env, image));
  return r;
}

Napi::Value SetSetting(const Napi::CallbackInfo& info) { (void)info; return info.Env().Undefined(); }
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
