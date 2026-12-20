// EchoWatch: V2V warning format and dashboard telemetry lines.
// Follows fcw-automotive-dashboard/docs/PROTOCOL.md.
// This file is identical in defender_v2/ and attacker_v2/.
#pragma once

#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "echowatch_crypto.h"

namespace ew
{
    // ---------------------------------------------------------------
    // V2V warning message
    //   v2: FCW_WARN|v=2|id=CAR_A|seq=42|ts=123456|claim_cm=50|brake=1|mac=<64 hex>
    //   v1: FCW_WARN                      (legacy, unsigned)
    //   anything else is malformed
    // The MAC is HMAC-SHA256 over everything before "|mac=".
    // ---------------------------------------------------------------
    enum Format
    {
        FMT_V1,
        FMT_V2,
        FMT_BAD
    };

    static const char *const FORMAT_NAMES[] = {"v1", "v2", "bad"};

    const size_t MAX_ID_LEN = 15;
    const uint32_t MAX_CLAIM_CM = 10000;

    struct Warning
    {
        Format fmt;
        char id[MAX_ID_LEN + 1];
        uint32_t seq;
        uint32_t ts;
        uint32_t claimCm;
        int brake;
        bool macChecked; // false when the filter mode does not use the signature
        bool macOk;
    };

    inline bool isIdChar(char c)
    {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
               (c >= '0' && c <= '9') || c == '_' || c == '-';
    }

    inline bool isHexChar(char c)
    {
        return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    }

    // Decimal digits only, 1..10 of them, value must fit in 32 bits.
    inline bool parseUint(const char *s, size_t len, uint32_t &out)
    {
        if (len == 0 || len > 10)
        {
            return false;
        }

        uint64_t v = 0;

        for (size_t i = 0; i < len; i++)
        {
            if (s[i] < '0' || s[i] > '9')
            {
                return false;
            }
            v = v * 10 + (uint64_t)(s[i] - '0');
        }

        if (v > 0xFFFFFFFFULL)
        {
            return false;
        }

        out = (uint32_t)v;
        return true;
    }

    // Builds a signed v2 warning into out. Returns its length, or 0 if it does not fit.
    inline size_t buildV2(char *out, size_t cap, const char *id, uint32_t seq, uint32_t ts,
                          uint32_t claimCm, int brake, const char *key)
    {
        int n = snprintf(out, cap, "FCW_WARN|v=2|id=%s|seq=%lu|ts=%lu|claim_cm=%lu|brake=%d",
                         id, (unsigned long)seq, (unsigned long)ts, (unsigned long)claimCm, brake ? 1 : 0);

        if (n <= 0 || (size_t)n + 5 + HEX_LEN + 1 > cap)
        {
            return 0;
        }

        char mac[HEX_LEN + 1];
        hmacHex(key, out, (size_t)n, mac);

        memcpy(out + n, "|mac=", 5);
        memcpy(out + n + 5, mac, HEX_LEN + 1);

        return (size_t)n + 5 + HEX_LEN;
    }

    // Parses a received packet (len bytes, need not be NUL-terminated).
    // With verifyMac == false the signature is not computed (filter modes that
    // do not check it), so that mode's latency does not include the HMAC.
    inline Warning parseWarning(const char *pkt, size_t len, const char *key, bool verifyMac)
    {
        Warning w;
        memset(&w, 0, sizeof(w));
        w.fmt = FMT_BAD;

        static const char V1[] = "FCW_WARN";
        static const char PREFIX[] = "FCW_WARN|v=2|";
        static const char MAC_TAG[] = "|mac=";
        const size_t prefixLen = sizeof(PREFIX) - 1;
        const size_t macFieldLen = sizeof(MAC_TAG) - 1 + HEX_LEN;

        if (len == sizeof(V1) - 1 && memcmp(pkt, V1, len) == 0)
        {
            w.fmt = FMT_V1;
            return w;
        }

        if (len < prefixLen + macFieldLen || memcmp(pkt, PREFIX, prefixLen) != 0)
        {
            return w;
        }

        // The MAC is always the last field: "|mac=" + 64 hex characters.
        const char *macField = pkt + len - macFieldLen;
        if (memcmp(macField, MAC_TAG, sizeof(MAC_TAG) - 1) != 0)
        {
            return w;
        }

        const char *mac = macField + sizeof(MAC_TAG) - 1;
        for (size_t i = 0; i < HEX_LEN; i++)
        {
            if (!isHexChar(mac[i]))
            {
                return w;
            }
        }

        // The signed fields, in this exact order.
        static const char *const KEYS[] = {"id", "seq", "ts", "claim_cm", "brake"};
        const int keyCount = 5;
        const char *p = pkt + prefixLen;
        const char *end = macField;

        for (int k = 0; k < keyCount; k++)
        {
            const char *sep = p;
            while (sep < end && *sep != '|')
            {
                sep++;
            }

            bool last = (k == keyCount - 1);
            if (last != (sep == end))
            {
                return w; // too few or too many fields
            }

            size_t keyLen = strlen(KEYS[k]);
            if ((size_t)(sep - p) < keyLen + 1 || memcmp(p, KEYS[k], keyLen) != 0 || p[keyLen] != '=')
            {
                return w;
            }

            const char *val = p + keyLen + 1;
            size_t valLen = (size_t)(sep - val);

            if (k == 0)
            {
                if (valLen == 0 || valLen > MAX_ID_LEN)
                {
                    return w;
                }
                for (size_t i = 0; i < valLen; i++)
                {
                    if (!isIdChar(val[i]))
                    {
                        return w;
                    }
                }
                memcpy(w.id, val, valLen);
                w.id[valLen] = '\0';
            }
            else if (k == 1)
            {
                if (!parseUint(val, valLen, w.seq))
                {
                    return w;
                }
            }
            else if (k == 2)
            {
                if (!parseUint(val, valLen, w.ts))
                {
                    return w;
                }
            }
            else if (k == 3)
            {
                if (!parseUint(val, valLen, w.claimCm) || w.claimCm > MAX_CLAIM_CM)
                {
                    return w;
                }
            }
            else
            {
                if (valLen != 1 || (val[0] != '0' && val[0] != '1'))
                {
                    return w;
                }
                w.brake = val[0] - '0';
            }

            p = sep + 1;
        }

        w.fmt = FMT_V2;

        if (verifyMac)
        {
            char expected[HEX_LEN + 1];
            hmacHex(key, pkt, (size_t)(macField - pkt), expected);
            w.macChecked = true;
            w.macOk = macEquals(expected, mac);
        }

        return w;
    }

    // ---------------------------------------------------------------
    // Telemetry line for the dashboard: "TLM {json}"
    // String values must be our own constants, validated IDs or IP
    // addresses; free text goes through sanitize() first.
    // ---------------------------------------------------------------
    class JsonLine
    {
    public:
        explicit JsonLine(const char *type)
        {
            n = 0;
            full = false;
            buf[0] = '\0';
            raw("TLM {");
            first = true;
            str("type", type);
        }

        void str(const char *k, const char *v)
        {
            key(k);
            raw("\"");
            raw(v);
            raw("\"");
        }

        void strOrNull(const char *k, bool has, const char *v)
        {
            if (has)
            {
                str(k, v);
            }
            else
            {
                null(k);
            }
        }

        void num(const char *k, double v, int decimals)
        {
            if (v != v || v > 1e9 || v < -1e9)
            {
                null(k); // NaN or nonsense never reaches the JSON
                return;
            }
            char t[32];
            snprintf(t, sizeof(t), "%.*f", decimals, v);
            key(k);
            raw(t);
        }

        void numOrNull(const char *k, bool has, double v, int decimals)
        {
            if (has)
            {
                num(k, v, decimals);
            }
            else
            {
                null(k);
            }
        }

        void unum(const char *k, unsigned long v)
        {
            char t[16];
            snprintf(t, sizeof(t), "%lu", v);
            key(k);
            raw(t);
        }

        void unumOrNull(const char *k, bool has, unsigned long v)
        {
            if (has)
            {
                unum(k, v);
            }
            else
            {
                null(k);
            }
        }

        void null(const char *k)
        {
            key(k);
            raw("null");
        }

        void beginObject(const char *k)
        {
            key(k);
            raw("{");
            first = true;
        }

        void endObject()
        {
            raw("}");
            first = false;
        }

        // Closes the object. Returns NULL if the line did not fit (never sent half a line).
        const char *finish()
        {
            raw("}");
            return full ? NULL : buf;
        }

    private:
        char buf[768];
        size_t n;
        bool first;
        bool full;

        void key(const char *k)
        {
            if (!first)
            {
                raw(",");
            }
            first = false;
            raw("\"");
            raw(k);
            raw("\":");
        }

        void raw(const char *s)
        {
            size_t l = strlen(s);
            if (full || n + l + 1 > sizeof(buf))
            {
                full = true;
                return;
            }
            memcpy(buf + n, s, l + 1);
            n += l;
        }
    };

    // Makes free text safe to put inside a JSON string (in place).
    inline void sanitize(char *s)
    {
        for (; *s; s++)
        {
            if (*s == '"' || *s == '\\' || (unsigned char)*s < 0x20 || (unsigned char)*s > 0x7e)
            {
                *s = '?';
            }
        }
    }
}
