// onyx_client.cc — the injected side that lives inside Roblox.
//
// What this file does:
//   1. recover the bootstrap block written by the injector
//   2. validate the session nonce and produce the HMAC proof
//   3. connect back over the named pipe
//   4. run the frame loop (HELLO / LOAD / EXEC / RESULT / LOG / STATE)
//   5. call into the executor seam for the Luau work
//
// What it deliberately does NOT do: find or hook the Luau VM. That lives
// behind onyx::executor:: (see executor.hpp) because it is version-specific to
// the Roblox client and must be maintained separately. The transport, auth,
// lifecycle and message handling all compile and run without it.
//
// Previous implementation, for contrast: plaintext TCP on 127.0.0.1 with a
// static "secretA", plus an opaque binary cache file with no schema.

#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <string>
#include <thread>
#include <vector>

#include "executor.hpp"  // the only seam into Luau
#include "hmac.hpp"      // sha256 + hmac, self-contained
#include "wire.hpp"      // shared frame layout with the JS core

namespace {

HMODULE g_self = nullptr;
std::atomic<bool> g_stop{false};
// One session thread per client process. A re-attach waits for the previous
// thread to finish instead of racing it on the same globals and pipe.
std::atomic<bool> g_sessionActive{false};

// Recovered during DllMain from the thread parameter the injector passed in.
struct Bootstrap {
  std::string pipe;
  std::string json;
};
Bootstrap g_bootstrap;

// Set by the JS/core side of the session during HELLO. Stored as a plain
// string and never logged.
std::string g_sessionNonce;
std::string g_challenge;
uint32_t g_pid = 0;

std::string jsonField(const std::string& json, const char* key) {
  const std::string needle = std::string("\"") + key + "\":";
  size_t at = json.find(needle);
  if (at == std::string::npos) return {};
  at += needle.size();
  while (at < json.size() && (json[at] == ' ' || json[at] == '\t')) at += 1;
  if (at >= json.size()) return {};
  if (json[at] == '"') {
    at += 1;
    size_t end = json.find('"', at);
    if (end == std::string::npos) return {};
    return json.substr(at, end - at);
  }
  size_t end = json.find_first_of(",}", at);
  return json.substr(at, end == std::string::npos ? std::string::npos : end - at);
}

std::string escapeJson(const std::string& in) {
  std::string out;
  out.reserve(in.size() + 8);
  for (char c : in) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned char>(c));
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

bool readBootstrap(void* param, Bootstrap& out) {
  if (!param) return false;
  auto* base = static_cast<uint8_t*>(param);
  uint32_t pipeLen = 0;
  uint32_t jsonLen = 0;
  memcpy(&pipeLen, base, 4);
  memcpy(&jsonLen, base + 4, 4);
  // Sanity: a corrupt block must not make us read gigabytes.
  if (pipeLen == 0 || pipeLen > 1024 || jsonLen == 0 || jsonLen > 4096) return false;
  out.pipe.assign(reinterpret_cast<char*>(base + 8), pipeLen);
  out.json.assign(reinterpret_cast<char*>(base + 8 + pipeLen), jsonLen);
  return true;
}

HANDLE connectPipe(const std::string& path) {
  for (int attempt = 0; attempt < 40 && !g_stop.load(); attempt += 1) {
    HANDLE h = CreateFileA(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                           0, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
      DWORD mode = PIPE_READMODE_BYTE;
      SetNamedPipeHandleState(h, &mode, nullptr, nullptr);
      return h;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  return INVALID_HANDLE_VALUE;
}

bool writeAll(HANDLE h, const void* data, size_t len) {
  const auto* p = static_cast<const uint8_t*>(data);
  while (len > 0) {
    DWORD wrote = 0;
    if (!WriteFile(h, p, static_cast<DWORD>(len), &wrote, nullptr) || wrote == 0) return false;
    p += wrote;
    len -= wrote;
  }
  return true;
}

bool readAll(HANDLE h, void* data, size_t len) {
  auto* p = static_cast<uint8_t*>(data);
  while (len > 0) {
    DWORD got = 0;
    if (!ReadFile(h, p, static_cast<DWORD>(len), &got, nullptr) || got == 0) return false;
    p += got;
    len -= got;
  }
  return true;
}

struct Link {
  HANDLE h = INVALID_HANDLE_VALUE;
  uint32_t seq = 0;

  bool send(uint32_t type, const std::string& json) {
    if (h == INVALID_HANDLE_VALUE) return false;
    onyx::wire::Frame f;
    f.type = type;
    f.seq = seq++;
    f.body = json;
    std::string buf = onyx::wire::encode(f);
    return writeAll(h, buf.data(), buf.size());
  }

  bool recv(onyx::wire::Frame& out) {
    std::string buf;
    return onyx::wire::readFrame(h, readAll, out);
  }

  void close() {
    if (h != INVALID_HANDLE_VALUE) {
      CloseHandle(h);
      h = INVALID_HANDLE_VALUE;
    }
  }
};

void reportState(Link& link) {
  const std::string state = onyx::executor::describeClient();
  link.send(onyx::wire::kState, "{" + state + "}");
}

void runSession(HANDLE pipe) {
  Link link;
  link.h = pipe;

  g_sessionNonce = jsonField(g_bootstrap.json, "nonce");
  g_challenge = jsonField(g_bootstrap.json, "challenge");
  g_pid = static_cast<uint32_t>(strtoul(jsonField(g_bootstrap.json, "pid").c_str(), nullptr, 10));

  // The attach key is derived by the host per attach attempt and travels with
  // the nonce in the bootstrap block. It is never the long-lived session key,
  // so a block captured after this attach cannot authenticate another one.
  const std::string attachKey = jsonField(g_bootstrap.json, "key");

  // HELLO: pid, challenge, and HMAC-SHA256(attachKey, nonce|challenge|pid).
  // Must match Session.proof() in core/session.js byte for byte.
  const std::string proof = onyx::hmac::hex(onyx::hmac::sha256Hmac(
      attachKey, g_sessionNonce + "|" + g_challenge + "|" + std::to_string(g_pid)));

  const std::string hello =
      "{\"pid\":" + std::to_string(g_pid) + ",\"challenge\":\"" + escapeJson(g_challenge) +
      "\",\"proof\":\"" + proof + "\",\"version\":\"" + ONYX_CLIENT_VERSION +
      "\",\"clientVersion\":\"" + escapeJson(onyx::executor::clientVersion()) + "\"}";

  if (!link.send(onyx::wire::kHello, hello)) {
    link.close();
    return;
  }

  onyx::executor::initialize();

  while (!g_stop.load()) {
    onyx::wire::Frame frame;
    if (!link.recv(frame)) break;

    switch (frame.type) {
      case onyx::wire::kWelcome:
        reportState(link);
        break;

      case onyx::wire::kLoad: {
        const std::string hash = jsonField(frame.body, "hash");
        const std::string source = jsonField(frame.body, "source");
        onyx::executor::load(hash, source);
        break;
      }

      case onyx::wire::kExec: {
        const std::string hash = jsonField(frame.body, "hash");
        onyx::executor::Result r = onyx::executor::execute(hash);
        if (!r.output.empty()) {
          std::string out = r.output;
          const size_t maxOut = 32 * 1024;
          if (out.size() > maxOut) out = out.substr(0, maxOut) + "\n[output truncated]";
          link.send(onyx::wire::kLog,
                    "{\"clientId\":\"onyx-" + std::to_string(g_pid) + "\",\"level\":\"" +
                        (r.ok ? "info" : "warn") + "\",\"text\":\"" + escapeJson(out) + "\"}");
        }
        link.send(onyx::wire::kResult,
                  "{\"clientId\":\"onyx-" + std::to_string(g_pid) + "\",\"hash\":\"" +
                      escapeJson(hash) + "\",\"ok\":" + (r.ok ? "true" : "false") +
                      ",\"error\":\"" + escapeJson(r.error) + "\",\"durationMs\":" +
                      std::to_string(r.durationMs) + "}");
        break;
      }

      case onyx::wire::kPing:
        link.send(onyx::wire::kPong, "{}");
        break;

      case onyx::wire::kBye:
        g_stop.store(true);
        break;

      default:
        break;
    }
  }

  onyx::executor::shutdown();
  link.close();
}

DWORD WINAPI sessionThread(LPVOID) {
  runSession(connectPipe(g_bootstrap.pipe));
  g_sessionActive.store(false);
  return 0;
}

}  // namespace

// Called by the injector on a second remote thread, with a pointer to the
// bootstrap block it wrote into this process. DllMain deliberately does
// nothing with lpReserved: for a dynamically loaded DLL it is not the load
// parameter, which is the bug that made the first version unload itself.
extern "C" __declspec(dllexport) DWORD WINAPI onyxBootstrap(LPVOID param) {
  Bootstrap boot;
  if (!readBootstrap(param, boot)) return 1;
  // Copy synchronously: the injector frees `param` as soon as we return.
  g_bootstrap = boot;
  // Re-attach after a detach is the same loaded DLL, so the session thread
  // must be allowed to run again — but only once the old one has exited.
  if (g_sessionActive.exchange(true)) return 3;
  g_stop.store(false);
  HANDLE thread = CreateThread(nullptr, 0, sessionThread, nullptr, 0, nullptr);
  if (!thread) {
    g_sessionActive.store(false);
    return 2;
  }
  CloseHandle(thread);
  return 0;
}

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_self = module;
    DisableThreadLibraryCalls(module);
  } else if (reason == DLL_PROCESS_DETACH) {
    g_stop.store(true);
  }
  return TRUE;
}
