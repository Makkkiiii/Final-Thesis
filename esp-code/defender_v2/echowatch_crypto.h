// EchoWatch: HMAC-SHA256 used to sign and verify V2V warnings.
//
// Self-contained (FIPS 180-4 SHA-256 + RFC 2104 HMAC) so that both boards run
// exactly the same code, independent of which crypto library version the
// ESP32 / ESP8266 board package ships. This file is identical in
// defender_v2/ and attacker_v2/.
#pragma once

#include <stdint.h>
#include <stddef.h>
#include <string.h>

namespace ew
{
    const size_t HASH_LEN = 32;
    const size_t HEX_LEN = 64;

    static const uint32_t SHA256_K[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

    struct Sha256
    {
        uint32_t h[8];
        uint8_t block[64];
        uint64_t totalLen;
        size_t fill;
    };

    inline uint32_t ror32(uint32_t x, int n)
    {
        return (x >> n) | (x << (32 - n));
    }

    inline void sha256Compress(Sha256 &s, const uint8_t *p)
    {
        uint32_t w[64];

        for (int i = 0; i < 16; i++)
        {
            w[i] = ((uint32_t)p[4 * i] << 24) | ((uint32_t)p[4 * i + 1] << 16) |
                   ((uint32_t)p[4 * i + 2] << 8) | (uint32_t)p[4 * i + 3];
        }

        for (int i = 16; i < 64; i++)
        {
            uint32_t s0 = ror32(w[i - 15], 7) ^ ror32(w[i - 15], 18) ^ (w[i - 15] >> 3);
            uint32_t s1 = ror32(w[i - 2], 17) ^ ror32(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }

        uint32_t a = s.h[0], b = s.h[1], c = s.h[2], d = s.h[3];
        uint32_t e = s.h[4], f = s.h[5], g = s.h[6], h = s.h[7];

        for (int i = 0; i < 64; i++)
        {
            uint32_t S1 = ror32(e, 6) ^ ror32(e, 11) ^ ror32(e, 25);
            uint32_t ch = (e & f) ^ (~e & g);
            uint32_t t1 = h + S1 + ch + SHA256_K[i] + w[i];
            uint32_t S0 = ror32(a, 2) ^ ror32(a, 13) ^ ror32(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t t2 = S0 + maj;

            h = g;
            g = f;
            f = e;
            e = d + t1;
            d = c;
            c = b;
            b = a;
            a = t1 + t2;
        }

        s.h[0] += a;
        s.h[1] += b;
        s.h[2] += c;
        s.h[3] += d;
        s.h[4] += e;
        s.h[5] += f;
        s.h[6] += g;
        s.h[7] += h;
    }

    inline void sha256Init(Sha256 &s)
    {
        static const uint32_t IV[8] = {
            0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
            0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};

        memcpy(s.h, IV, sizeof(IV));
        s.totalLen = 0;
        s.fill = 0;
    }

    inline void sha256Update(Sha256 &s, const uint8_t *data, size_t len)
    {
        s.totalLen += len;

        while (len > 0)
        {
            size_t take = 64 - s.fill;
            if (take > len)
            {
                take = len;
            }

            memcpy(s.block + s.fill, data, take);
            s.fill += take;
            data += take;
            len -= take;

            if (s.fill == 64)
            {
                sha256Compress(s, s.block);
                s.fill = 0;
            }
        }
    }

    inline void sha256Final(Sha256 &s, uint8_t out[HASH_LEN])
    {
        uint64_t bitLen = s.totalLen * 8;

        s.block[s.fill++] = 0x80;

        if (s.fill > 56)
        {
            memset(s.block + s.fill, 0, 64 - s.fill);
            sha256Compress(s, s.block);
            s.fill = 0;
        }

        memset(s.block + s.fill, 0, 56 - s.fill);

        for (int i = 0; i < 8; i++)
        {
            s.block[56 + i] = (uint8_t)(bitLen >> (56 - 8 * i));
        }

        sha256Compress(s, s.block);

        for (int i = 0; i < 8; i++)
        {
            out[4 * i] = (uint8_t)(s.h[i] >> 24);
            out[4 * i + 1] = (uint8_t)(s.h[i] >> 16);
            out[4 * i + 2] = (uint8_t)(s.h[i] >> 8);
            out[4 * i + 3] = (uint8_t)s.h[i];
        }
    }

    // HMAC-SHA256 (RFC 2104).
    inline void hmacSha256(const uint8_t *key, size_t keyLen,
                           const uint8_t *msg, size_t msgLen,
                           uint8_t out[HASH_LEN])
    {
        uint8_t k0[64];
        memset(k0, 0, sizeof(k0));

        Sha256 s;

        if (keyLen > 64)
        {
            sha256Init(s);
            sha256Update(s, key, keyLen);
            sha256Final(s, k0);
        }
        else
        {
            memcpy(k0, key, keyLen);
        }

        uint8_t pad[64];
        uint8_t inner[HASH_LEN];

        for (int i = 0; i < 64; i++)
        {
            pad[i] = k0[i] ^ 0x36;
        }

        sha256Init(s);
        sha256Update(s, pad, 64);
        sha256Update(s, msg, msgLen);
        sha256Final(s, inner);

        for (int i = 0; i < 64; i++)
        {
            pad[i] = k0[i] ^ 0x5c;
        }

        sha256Init(s);
        sha256Update(s, pad, 64);
        sha256Update(s, inner, HASH_LEN);
        sha256Final(s, out);
    }

    // Lower-case hex, NUL-terminated: out needs 2 * len + 1 bytes.
    inline void toHex(const uint8_t *in, size_t len, char *out)
    {
        static const char DIGITS[] = "0123456789abcdef";

        for (size_t i = 0; i < len; i++)
        {
            out[2 * i] = DIGITS[in[i] >> 4];
            out[2 * i + 1] = DIGITS[in[i] & 0x0f];
        }

        out[2 * len] = '\0';
    }

    // HMAC-SHA256 of a text message with a text key, as 64 hex characters.
    inline void hmacHex(const char *key, const char *msg, size_t msgLen, char out[HEX_LEN + 1])
    {
        uint8_t mac[HASH_LEN];
        hmacSha256((const uint8_t *)key, strlen(key), (const uint8_t *)msg, msgLen, mac);
        toHex(mac, HASH_LEN, out);
    }

    // Compares two hex MACs without stopping at the first difference, so the
    // time taken does not reveal how many leading characters were right.
    inline bool macEquals(const char *a, const char *b)
    {
        uint8_t diff = 0;

        for (size_t i = 0; i < HEX_LEN; i++)
        {
            char ca = a[i];
            char cb = b[i];

            if (ca >= 'A' && ca <= 'F')
            {
                ca = ca - 'A' + 'a';
            }
            if (cb >= 'A' && cb <= 'F')
            {
                cb = cb - 'A' + 'a';
            }

            diff |= (uint8_t)(ca ^ cb);
        }

        return diff == 0;
    }

    // RFC 4231, test case 2. Run once at boot to prove the implementation.
    inline bool selfTest()
    {
        const char *expected = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
        const char *msg = "what do ya want for nothing?";
        char got[HEX_LEN + 1];

        hmacHex("Jefe", msg, strlen(msg), got);
        return strcmp(got, expected) == 0;
    }
}
