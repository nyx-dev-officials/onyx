// wire.hpp — must stay byte-identical to onyx/core/protocol.js
//
//   uint32 length | uint32 type | uint32 seq | body(length bytes)

#pragma once

#include <cstdint>
#include <cstring>
#include <string>

namespace onyx::wire {

enum : uint32_t {
  kHello = 0x01,
  kWelcome = 0x02,
  kState = 0x03,
  kLoad = 0x04,
  kExec = 0x05,
  kResult = 0x06,
  kLog = 0x07,
  kPing = 0x08,
  kPong = 0x09,
  kBye = 0x0a,
};

constexpr uint32_t kHeaderBytes = 12;
constexpr uint32_t kMaxBody = 8u * 1024u * 1024u;

struct Frame {
  uint32_t type = 0;
  uint32_t seq = 0;
  std::string body;
};

inline std::string encode(const Frame& f) {
  std::string out;
  out.resize(kHeaderBytes + f.body.size());
  auto put = [&](uint32_t v, size_t at) {
    out[at] = static_cast<char>(v & 0xff);
    out[at + 1] = static_cast<char>((v >> 8) & 0xff);
    out[at + 2] = static_cast<char>((v >> 16) & 0xff);
    out[at + 3] = static_cast<char>((v >> 24) & 0xff);
  };
  put(static_cast<uint32_t>(f.body.size()), 0);
  put(f.type, 4);
  put(f.seq, 8);
  memcpy(&out[kHeaderBytes], f.body.data(), f.body.size());
  return out;
}

inline uint32_t getU32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

// readAll is supplied by the caller so this header stays free of Win32.
template <typename Handle, typename Reader>
inline bool readFrame(Handle, Reader readAll, Frame& out) {
  uint8_t header[kHeaderBytes];
  if (!readAll(nullptr, header, kHeaderBytes)) return false;
  const uint32_t len = getU32(header);
  if (len > kMaxBody) return false;
  out.type = getU32(header + 4);
  out.seq = getU32(header + 8);
  out.body.resize(len);
  if (len == 0) return true;
  return readAll(nullptr, &out.body[0], len);
}

}  // namespace onyx::wire
