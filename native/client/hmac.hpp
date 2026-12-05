// hmac.hpp — SHA-256 + HMAC, dependency-free.
//
// The client side must not link libcrypto: the injected process should not pull
// in a large TLS stack it never uses. This is the standard FIPS 180-4 / RFC 2104
// construction and is only used for the per-session handshake proof.

#pragma once

#include <array>
#include <cstdint>
#include <cstring>
#include <string>

namespace onyx::hmac {

struct Sha256 {
  std::array<uint32_t, 8> h{
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};

  static uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

  void block(const uint8_t* p) {
    static const uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2};

    uint32_t w[64];
    for (int i = 0; i < 16; i += 1) {
      w[i] = (static_cast<uint32_t>(p[i * 4]) << 24) | (static_cast<uint32_t>(p[i * 4 + 1]) << 16) |
             (static_cast<uint32_t>(p[i * 4 + 2]) << 8) | static_cast<uint32_t>(p[i * 4 + 3]);
    }
    for (int i = 16; i < 64; i += 1) {
      const uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      const uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; i += 1) {
      const uint32_t s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const uint32_t ch = (e & f) ^ (~e & g);
      const uint32_t t1 = hh + s1 + ch + k[i] + w[i];
      const uint32_t s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
      const uint32_t t2 = s0 + maj;
      hh = g; g = f; f = e; e = d + t1;
      d = c; c = b; b = a; a = t1 + t2;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d;
    h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }

  std::array<uint8_t, 32> finish(const std::string& msg) {
    const uint64_t bits = static_cast<uint64_t>(msg.size()) * 8ull;
    std::string padded = msg;
    padded.push_back(static_cast<char>(0x80));
    while (padded.size() % 64 != 56) padded.push_back('\0');
    for (int i = 7; i >= 0; i -= 1) {
      padded.push_back(static_cast<char>((bits >> (i * 8)) & 0xff));
    }
    for (size_t off = 0; off < padded.size(); off += 64) {
      block(reinterpret_cast<const uint8_t*>(padded.data() + off));
    }
    std::array<uint8_t, 32> out{};
    for (int i = 0; i < 8; i += 1) {
      out[i * 4] = static_cast<uint8_t>((h[i] >> 24) & 0xff);
      out[i * 4 + 1] = static_cast<uint8_t>((h[i] >> 16) & 0xff);
      out[i * 4 + 2] = static_cast<uint8_t>((h[i] >> 8) & 0xff);
      out[i * 4 + 3] = static_cast<uint8_t>(h[i] & 0xff);
    }
    return out;
  }
};

inline std::array<uint8_t, 32> sha256(const std::string& msg) { return Sha256().finish(msg); }

// Must match Session.proof() in core/session.js exactly:
//   HMAC-SHA256(key, nonce|challenge|pid)
inline std::array<uint8_t, 32> sha256Hmac(const std::string& key, const std::string& data) {
  std::string k = key;
  if (k.size() > 64) {
    auto d = sha256(k);
    k.assign(reinterpret_cast<const char*>(d.data()), d.size());
  }
  k.resize(64, '\0');
  std::string inner(64, '\0');
  std::string outer(64, '\0');
  for (size_t i = 0; i < 64; i += 1) {
    inner[i] = static_cast<char>(static_cast<uint8_t>(k[i]) ^ 0x36);
    outer[i] = static_cast<char>(static_cast<uint8_t>(k[i]) ^ 0x5c);
  }
  auto innerHash = sha256(inner + data);
  std::string tail(reinterpret_cast<const char*>(innerHash.data()), innerHash.size());
  return sha256(outer + tail);
}

inline std::string hex(const std::array<uint8_t, 32>& bytes) {
  static const char* digits = "0123456789abcdef";
  std::string out;
  out.reserve(64);
  for (uint8_t b : bytes) {
    out.push_back(digits[b >> 4]);
    out.push_back(digits[b & 0x0f]);
  }
  return out;
}

}  // namespace onyx::hmac
