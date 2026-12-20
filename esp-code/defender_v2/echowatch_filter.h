// EchoWatch: the warning filter (defender only).
//
// Mirrors the dashboard's reference implementation (fcw-automotive-dashboard/js/demo.js,
// Simulator.receive) so the hardware and the simulator decide identically.
//
// Filter modes (PROTOCOL.md section 4):
//   NONE  - format                                         baseline
//   AUTH  - format, auth, fresh                            communication security only
//   US    - format, auth, fresh, proximity                 ultrasonic plausibility
//   FUSED - format, auth, fresh, proximity, consistency, motion   ultrasonic + IMU (proposed)
#pragma once

#include <stdint.h>
#include <string.h>
#include <math.h>

#include "echowatch_protocol.h"

namespace ew
{
    enum Mode
    {
        MODE_NONE,
        MODE_AUTH,
        MODE_US,
        MODE_FUSED,
        MODE_COUNT
    };

    static const char *const MODE_NAMES[MODE_COUNT] = {"NONE", "AUTH", "US", "FUSED"};

    enum CheckId
    {
        CHK_FORMAT,
        CHK_AUTH,
        CHK_FRESH,
        CHK_PROXIMITY,
        CHK_CONSISTENCY,
        CHK_MOTION,
        CHK_COUNT
    };

    static const char *const CHECK_NAMES[CHK_COUNT] = {
        "format", "auth", "fresh", "proximity", "consistency", "motion"};

    enum CheckState
    {
        CHECK_SKIP,
        CHECK_PASS,
        CHECK_FAIL
    };

    static const char *const STATE_NAMES[] = {"skip", "pass", "fail"};

    // Motion check: the last readings must be steady and the object must not be moving away fast.
    const float STABLE_SPREAD_CM = 8.0f;
    const float MAX_RECEDING_CMS = 40.0f;

    struct Config
    {
        Mode mode;
        float thrCm; // proximity threshold
        float tolCm; // allowed difference between claimed and measured distance
        float ttcS;  // time-to-collision limit (informational only)
    };

    // What the defender's own sensors say at the moment the warning arrives.
    struct Evidence
    {
        bool hasDistance;
        float distanceCm; // median of the last few ultrasonic samples
        bool hasSpread;
        float spreadCm;   // standard deviation of the recent samples
        bool hasSpeed;
        float speedCms;   // negative = getting closer
        bool confirmed;   // the decision distance is backed by at least 2 recent readings
        bool shock;       // IMU saw a knock: ultrasonic readings are unreliable right now
    };

    // True if at least 2 of the given readings lie within STABLE_SPREAD_CM of the
    // median. An object that suddenly appears (a car cutting in) is confirmed as
    // soon as a second reading agrees; a single glitch reading never is.
    inline bool medianConfirmed(const float *readings, int n, float median)
    {
        int agree = 0;

        for (int i = 0; i < n; i++)
        {
            if (fabsf(readings[i] - median) <= STABLE_SPREAD_CM)
            {
                agree++;
            }
        }

        return agree >= 2;
    }

    // Straight-line fit through the recent distance samples (least squares).
    // speed  = slope in cm/s (negative = getting closer)
    // spread = how far the samples scatter AROUND that line (residual standard
    //          deviation). A steady approach lies on the line, so it counts as
    //          steady; only noise and spikes scatter off it.
    struct Trend
    {
        bool valid; // needs at least 3 samples
        float speedCms;
        float spreadCm;
    };

    inline Trend fitTrend(const float *xs, const float *ys, int n)
    {
        Trend t = {false, 0, 0};

        if (n < 3)
        {
            return t;
        }

        float mx = 0, my = 0;
        for (int i = 0; i < n; i++)
        {
            mx += xs[i];
            my += ys[i];
        }
        mx /= n;
        my /= n;

        float num = 0, den = 0;
        for (int i = 0; i < n; i++)
        {
            num += (xs[i] - mx) * (ys[i] - my);
            den += (xs[i] - mx) * (xs[i] - mx);
        }

        float slope = den > 0 ? num / den : 0;

        float ss = 0;
        for (int i = 0; i < n; i++)
        {
            float residual = ys[i] - (my + slope * (xs[i] - mx));
            ss += residual * residual;
        }

        t.valid = true;
        t.speedCms = slope;
        t.spreadCm = sqrtf(ss / n);
        return t;
    }

    inline bool modeRuns(Mode mode, CheckId check)
    {
        switch (check)
        {
        case CHK_FORMAT:
            return true;
        case CHK_AUTH:
        case CHK_FRESH:
            return mode >= MODE_AUTH;
        case CHK_PROXIMITY:
            return mode >= MODE_US;
        default:
            return mode >= MODE_FUSED;
        }
    }

    // Highest accepted sequence number per sender (replay protection).
    class SeqTable
    {
    public:
        SeqTable()
        {
            clear();
        }

        void clear()
        {
            memset(entries, 0, sizeof(entries));
            next = 0;
        }

        bool lookup(const char *id, uint32_t &seq) const
        {
            for (int i = 0; i < SIZE; i++)
            {
                if (entries[i].used && strcmp(entries[i].id, id) == 0)
                {
                    seq = entries[i].seq;
                    return true;
                }
            }
            return false;
        }

        void remember(const char *id, uint32_t seq)
        {
            for (int i = 0; i < SIZE; i++)
            {
                if (entries[i].used && strcmp(entries[i].id, id) == 0)
                {
                    entries[i].seq = seq;
                    return;
                }
            }

            Entry &e = entries[next];
            next = (next + 1) % SIZE;
            e.used = true;
            strncpy(e.id, id, MAX_ID_LEN);
            e.id[MAX_ID_LEN] = '\0';
            e.seq = seq;
        }

    private:
        static const int SIZE = 8;

        struct Entry
        {
            bool used;
            char id[MAX_ID_LEN + 1];
            uint32_t seq;
        };

        Entry entries[SIZE];
        int next;
    };

    struct Verdict
    {
        CheckState checks[CHK_COUNT];
        bool accept;
        int firstFail; // CheckId of the first failed check, or -1
    };

    inline Verdict evaluate(const Warning &w, const Config &cfg, const Evidence &ev, SeqTable &seen)
    {
        Verdict v;

        for (int i = 0; i < CHK_COUNT; i++)
        {
            v.checks[i] = CHECK_SKIP;
        }

        v.checks[CHK_FORMAT] = (w.fmt == FMT_BAD) ? CHECK_FAIL : CHECK_PASS;

        if (v.checks[CHK_FORMAT] == CHECK_PASS)
        {
            if (modeRuns(cfg.mode, CHK_AUTH))
            {
                v.checks[CHK_AUTH] = (w.fmt == FMT_V2 && w.macChecked && w.macOk) ? CHECK_PASS : CHECK_FAIL;
            }

            if (modeRuns(cfg.mode, CHK_FRESH) && w.fmt == FMT_V2)
            {
                uint32_t last;
                bool known = seen.lookup(w.id, last);
                v.checks[CHK_FRESH] = (!known || w.seq > last) ? CHECK_PASS : CHECK_FAIL;
            }

            if (modeRuns(cfg.mode, CHK_PROXIMITY))
            {
                v.checks[CHK_PROXIMITY] =
                    (ev.hasDistance && ev.distanceCm <= cfg.thrCm) ? CHECK_PASS : CHECK_FAIL;
            }

            // One-sided on purpose: the claim fails only if the real obstacle is FARTHER
            // away than claimed (an invented or exaggerated hazard). A hazard that is
            // closer than claimed is real and more urgent, so it must never be hidden.
            if (modeRuns(cfg.mode, CHK_CONSISTENCY) && w.fmt == FMT_V2)
            {
                v.checks[CHK_CONSISTENCY] =
                    (ev.hasDistance && ev.distanceCm <= (float)w.claimCm + cfg.tolCm) ? CHECK_PASS : CHECK_FAIL;
            }

            if (modeRuns(cfg.mode, CHK_MOTION))
            {
                if (ev.shock)
                {
                    v.checks[CHK_MOTION] = CHECK_SKIP; // knock: fall back to the other checks
                }
                else if (!ev.hasSpread && !ev.confirmed)
                {
                    v.checks[CHK_MOTION] = CHECK_FAIL; // not enough readings to trust
                }
                else
                {
                    // Reliable if the readings follow a smooth trend (steady or approaching)
                    // OR the distance used is confirmed by a second reading (sudden cut-in).
                    bool smooth = ev.hasSpread && ev.spreadCm <= STABLE_SPREAD_CM;
                    bool reliable = smooth || ev.confirmed;
                    // The speed is only meaningful when the trend is smooth: a jump or a
                    // single glitch bends the fitted line and fakes a large speed.
                    bool notLeaving = !(smooth && ev.hasSpeed && ev.speedCms >= MAX_RECEDING_CMS);
                    v.checks[CHK_MOTION] = (reliable && notLeaving) ? CHECK_PASS : CHECK_FAIL;
                }
            }
        }

        // Only an authentic, fresh message moves the replay window forward.
        if (w.fmt == FMT_V2 && v.checks[CHK_AUTH] == CHECK_PASS && v.checks[CHK_FRESH] == CHECK_PASS)
        {
            seen.remember(w.id, w.seq);
        }

        v.firstFail = -1;
        for (int i = 0; i < CHK_COUNT; i++)
        {
            if (v.checks[i] == CHECK_FAIL)
            {
                v.firstFail = i;
                break;
            }
        }
        v.accept = (v.firstFail < 0);

        return v;
    }
}
