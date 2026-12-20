// =====================================================================
// EchoWatch defender - firmware v2 (ESP32 Dev Module)
//
// Receives V2V forward-collision warnings over UDP and decides, using its own
// sensors, whether to show them to the driver. Implements
// fcw-automotive-dashboard/docs/PROTOCOL.md:
//   - signed v2 warnings (HMAC-SHA256) plus legacy v1 "FCW_WARN"
//   - replay protection with per-sender sequence numbers
//   - ultrasonic sampled continuously at 10 Hz in the background, so a
//     decision never waits for a new measurement
//   - IMU polled at 50 Hz for knocks / braking
//   - four filter modes (NONE, AUTH, US, FUSED), switchable from the dashboard
//   - decision latency measured on the ESP32 itself with micros()
//   - "TLM {json}" telemetry lines for the dashboard over USB serial
//
// Needs secrets.h in this folder with HOME_SSID, HOME_PASS, HOTSPOT_SSID,
// HOTSPOT_PASS and FCW_SHARED_KEY (the same key as on the sender).
// =====================================================================

#include <WiFi.h>
#include <WiFiMulti.h>
#include <WiFiUdp.h>
#include <Wire.h>
#include <Preferences.h>
#include <math.h>
#include <string.h>
#include <stdlib.h>

#include "secrets.h"

#ifndef FCW_SHARED_KEY
#error "Add FCW_SHARED_KEY to secrets.h - the same value as in attacker_v2/secrets.h"
#endif

#include "echowatch_crypto.h"
#include "echowatch_protocol.h"
#include "echowatch_filter.h"

const char *FW_VERSION = "2.0.0";

// =========================
// Wi-Fi and UDP
// =========================
WiFiMulti wifiMulti;
const uint32_t WIFI_CONNECT_TIMEOUT_MS = 10000;

WiFiUDP udp;
const unsigned int UDP_PORT = 4210;
char incomingPacket[256];

// Some networks (routers with extenders or mesh) deliver the same packet twice,
// a few milliseconds apart. A byte-identical copy from the same sender within
// this window is a network duplicate, not a new warning: it is dropped without
// a decision, an ACK or a trial. (A deliberate REPLAY arrives much later and is
// still judged - and rejected - by the freshness check.)
const unsigned long DUPLICATE_WINDOW_MS = 250;
char lastPacket[256];
size_t lastPacketLength = 0;
IPAddress lastPacketFrom;
unsigned long lastPacketAt = 0;
unsigned long duplicatesDropped = 0;

// =========================
// Pins
// =========================
const int TRIG_PIN = 5;
const int ECHO_PIN = 18;   // through the voltage divider

const int GREEN_LED = 2;   // warning rejected
const int RED_LED = 4;     // warning accepted
const int BUZZER_PIN = 17; // transistor -> buzzer

// =========================
// Filter settings (changed from the dashboard, kept across restarts)
// =========================
ew::Config cfg = {ew::MODE_FUSED, 100.0f, 25.0f, 3.0f};
ew::SeqTable seenSeq;
Preferences prefs;
unsigned long trialCount = 0;

// =========================
// Ultrasonic: one ping every 100 ms, timed by an interrupt (non-blocking)
// =========================
const unsigned long SAMPLE_INTERVAL_MS = 100;
const uint32_t MAX_ECHO_US = 25000; // ~4.3 m; longer = no echo
const float MIN_DISTANCE_CM = 2.0f;
const float US_PER_CM_ROUND_TRIP = 58.3f; // 2 / 0.0343 cm/us

const int HISTORY_LEN = 10;
const int MEDIAN_WINDOW = 3; // decision distance = median of the last 3 samples
const int TREND_WINDOW = 5;  // closing speed and spread from the last 5 samples

struct DistanceSample
{
    unsigned long atMs;
    bool valid;
    float cm;
};

DistanceSample history[HISTORY_LEN];
int historyCount = 0;
int historyNext = 0;

volatile uint32_t echoRiseUs = 0;
volatile uint32_t echoWidthUs = 0;
volatile bool echoHigh = false;
volatile bool echoDone = false;

bool pingInFlight = false;
unsigned long lastSampleAt = 0;

struct Kinematics
{
    bool hasSpeed;
    float speedCms; // negative = getting closer
    bool hasSpread;
    float spreadCm;
    bool hasTtc;
    float ttcS;
};

// =========================
// IMU (MPU-6050 compatible; this clone reports WHO_AM_I 0x72)
// =========================
const byte IMU_ADDR = 0x68;
const unsigned long IMU_INTERVAL_MS = 20;

const float ACC_LSB_PER_G = 16384.0f;  // +-2 g (power-on default)
const float GYRO_LSB_PER_DPS = 131.0f; // +-250 deg/s (power-on default)
const int CALIB_SAMPLES = 200;
const int CALIB_MAX_GYRO_SPREAD = 300; // raw units (~2.3 deg/s): more means the board moved

// The board lies flat, chip facing up, IMU X axis pointing to the front of the car.
const int FORWARD_AXIS = 0;

const float SHOCK_G = 0.5f;      // sudden change in total acceleration
const float SHOCK_DPS = 250.0f;  // or a fast rotation
const unsigned long SHOCK_HOLD_MS = 300;
const float BRAKING_G = 0.3f;    // forward deceleration
const float MOVING_G = 0.08f;
const float MOVING_DPS = 10.0f;

bool imuCalibrated = false;
float accOffset[3] = {0, 0, 0};
float gyroOffset[3] = {0, 0, 0};

bool imuReadable = false;
float accForwardG = 0;
float accDeviationG = 0; // |a| - 1 g
float gyroDps = 0;
bool shockSeen = false;
unsigned long lastShockAt = 0;
unsigned long lastImuAt = 0;
const char *motionState = "STATIONARY";

// =========================
// Outputs (non-blocking timers)
// =========================
bool warningOutputActive = false;
bool warningBuzzerActive = false;
unsigned long warningOutputStartedAt = 0;

const unsigned long BUZZER_DURATION_MS = 500;
const unsigned long LED_DURATION_MS = 1000;

// =========================
// Serial commands from the dashboard
// =========================
char commandLine[64];
size_t commandLength = 0;

// =====================================================================
// Telemetry helpers
// =====================================================================
void sendTelemetry(ew::JsonLine &line)
{
    const char *text = line.finish();

    if (text != NULL)
    {
        Serial.println(text);
    }
}

void logTelemetry(const char *level, const char *message)
{
    char clean[128];
    strncpy(clean, message, sizeof(clean) - 1);
    clean[sizeof(clean) - 1] = '\0';
    ew::sanitize(clean);

    ew::JsonLine line("log");
    line.str("level", level);
    line.str("msg", clean);
    sendTelemetry(line);
}

// type is "hello" (boot, STATUS) or "config" (after a setting changed)
void sendConfig(const char *type)
{
    char ip[16] = "";

    if (WiFi.status() == WL_CONNECTED)
    {
        strncpy(ip, WiFi.localIP().toString().c_str(), sizeof(ip) - 1);
        ip[sizeof(ip) - 1] = '\0';
    }

    ew::JsonLine line(type);
    line.str("node", "defender");
    line.str("fw", FW_VERSION);
    line.str("ip", ip);
    line.str("mode", ew::MODE_NAMES[cfg.mode]);
    line.num("thr_cm", cfg.thrCm, 0);
    line.num("tol_cm", cfg.tolCm, 0);
    line.num("ttc_s", cfg.ttcS, 1);
    sendTelemetry(line);
}

// =====================================================================
// Settings storage
// =====================================================================
void loadSettings()
{
    prefs.begin("echowatch", false);

    uint8_t mode = prefs.getUChar("mode", ew::MODE_FUSED);
    float thr = prefs.getFloat("thr", 100.0f);
    float tol = prefs.getFloat("tol", 25.0f);
    float ttc = prefs.getFloat("ttc", 3.0f);

    cfg.mode = (mode < ew::MODE_COUNT) ? (ew::Mode)mode : ew::MODE_FUSED;
    cfg.thrCm = (thr >= 5 && thr <= 400) ? thr : 100.0f;
    cfg.tolCm = (tol >= 1 && tol <= 200) ? tol : 25.0f;
    cfg.ttcS = (ttc >= 0.5f && ttc <= 30) ? ttc : 3.0f;
}

void saveSettings()
{
    prefs.putUChar("mode", (uint8_t)cfg.mode);
    prefs.putFloat("thr", cfg.thrCm);
    prefs.putFloat("tol", cfg.tolCm);
    prefs.putFloat("ttc", cfg.ttcS);
}

// =====================================================================
// IMU
// =====================================================================
int16_t read16(byte highByte, byte lowByte)
{
    return (int16_t)((highByte << 8) | lowByte);
}

void writeIMU(byte reg, byte value)
{
    Wire.beginTransmission(IMU_ADDR);
    Wire.write(reg);
    Wire.write(value);
    Wire.endTransmission();
}

bool readIMU(int16_t &ax, int16_t &ay, int16_t &az,
             int16_t &gx, int16_t &gy, int16_t &gz)
{
    Wire.beginTransmission(IMU_ADDR);
    Wire.write(0x3B);

    if (Wire.endTransmission(false) != 0)
    {
        return false;
    }

    if (Wire.requestFrom((int)IMU_ADDR, 14) != 14)
    {
        return false;
    }

    byte data[14];

    for (int i = 0; i < 14; i++)
    {
        data[i] = Wire.read();
    }

    ax = read16(data[0], data[1]);
    ay = read16(data[2], data[3]);
    az = read16(data[4], data[5]);

    gx = read16(data[8], data[9]);
    gy = read16(data[10], data[11]);
    gz = read16(data[12], data[13]);

    return true;
}

// Averages CALIB_SAMPLES readings while the board is still:
// accelerometer X/Y -> 0 g, Z -> +1 g (gravity); gyroscope -> 0 deg/s.
void calibrateIMU()
{
    Serial.println("Calibrating IMU - keep the board flat and still...");

    long sum[6] = {0, 0, 0, 0, 0, 0};
    int16_t minG[3] = {32767, 32767, 32767};
    int16_t maxG[3] = {-32768, -32768, -32768};
    int good = 0;

    for (int i = 0; i < CALIB_SAMPLES; i++)
    {
        int16_t r[6];

        if (readIMU(r[0], r[1], r[2], r[3], r[4], r[5]))
        {
            for (int k = 0; k < 6; k++)
            {
                sum[k] += r[k];
            }

            for (int k = 0; k < 3; k++)
            {
                minG[k] = min(minG[k], r[3 + k]);
                maxG[k] = max(maxG[k], r[3 + k]);
            }

            good++;
        }

        delay(5);
    }

    if (good < CALIB_SAMPLES / 2)
    {
        Serial.println("IMU calibration FAILED (too few readings) - using raw values.");
        logTelemetry("warn", "IMU calibration failed - using raw values");
        return;
    }

    for (int k = 0; k < 3; k++)
    {
        accOffset[k] = (float)sum[k] / good;
        gyroOffset[k] = (float)sum[3 + k] / good;
    }
    accOffset[2] -= ACC_LSB_PER_G; // keep +1 g of gravity on Z
    imuCalibrated = true;

    Serial.print("IMU calibrated from ");
    Serial.print(good);
    Serial.println(" samples.");

    for (int k = 0; k < 3; k++)
    {
        if (maxG[k] - minG[k] > CALIB_MAX_GYRO_SPREAD)
        {
            Serial.println("WARNING: the board moved during calibration - press EN/RST to redo it.");
            logTelemetry("warn", "Board moved during IMU calibration - press EN/RST to redo it");
            break;
        }
    }
}

void pollIMU()
{
    unsigned long now = millis();

    if (now - lastImuAt < IMU_INTERVAL_MS)
    {
        return;
    }
    lastImuAt = now;

    int16_t r[6];

    if (!readIMU(r[0], r[1], r[2], r[3], r[4], r[5]))
    {
        imuReadable = false;
        return;
    }
    imuReadable = true;

    float a[3], g[3];

    for (int k = 0; k < 3; k++)
    {
        a[k] = (r[k] - accOffset[k]) / ACC_LSB_PER_G;
        g[k] = (r[3 + k] - gyroOffset[k]) / GYRO_LSB_PER_DPS;
    }

    accForwardG = a[FORWARD_AXIS];
    accDeviationG = sqrtf(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) - 1.0f;
    gyroDps = sqrtf(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]);

    if (fabsf(accDeviationG) > SHOCK_G || gyroDps > SHOCK_DPS)
    {
        shockSeen = true;
        lastShockAt = now;
    }

    if (shockSeen && now - lastShockAt < SHOCK_HOLD_MS)
    {
        motionState = "SHOCK";
    }
    else if (accForwardG < -BRAKING_G)
    {
        motionState = "BRAKING";
    }
    else if (fabsf(accDeviationG) > MOVING_G || gyroDps > MOVING_DPS)
    {
        motionState = "MOVING";
    }
    else
    {
        motionState = "STATIONARY";
    }
}

// =====================================================================
// Ultrasonic
// =====================================================================
void IRAM_ATTR onEchoChange()
{
    uint32_t now = micros();

    if (digitalRead(ECHO_PIN) == HIGH)
    {
        echoRiseUs = now;
        echoHigh = true;
    }
    else if (echoHigh)
    {
        echoWidthUs = now - echoRiseUs;
        echoHigh = false;
        echoDone = true;
    }
}

void triggerPing()
{
    echoDone = false;

    digitalWrite(TRIG_PIN, LOW);
    delayMicroseconds(2);
    digitalWrite(TRIG_PIN, HIGH);
    delayMicroseconds(10);
    digitalWrite(TRIG_PIN, LOW);
}

DistanceSample finishPing(unsigned long now)
{
    DistanceSample s = {now, false, 0};

    if (echoDone)
    {
        uint32_t width = echoWidthUs;

        if (width > 0 && width <= MAX_ECHO_US)
        {
            float cm = width / US_PER_CM_ROUND_TRIP;

            if (cm >= MIN_DISTANCE_CM)
            {
                s.valid = true;
                s.cm = cm;
            }
        }
    }

    return s;
}

void pushHistory(const DistanceSample &s)
{
    history[historyNext] = s;
    historyNext = (historyNext + 1) % HISTORY_LEN;

    if (historyCount < HISTORY_LEN)
    {
        historyCount++;
    }
}

// i = 0 is the newest sample
const DistanceSample &recentSample(int i)
{
    int index = (historyNext - 1 - i + HISTORY_LEN) % HISTORY_LEN;
    return history[index];
}

// Median of the valid samples among the last MEDIAN_WINDOW.
// confirmed = at least 2 of those samples agree with the median.
bool medianDistance(float &out, bool &confirmed)
{
    confirmed = false;

    float v[MEDIAN_WINDOW];
    int n = 0;

    for (int i = 0; i < MEDIAN_WINDOW && i < historyCount; i++)
    {
        const DistanceSample &s = recentSample(i);

        if (s.valid)
        {
            v[n++] = s.cm;
        }
    }

    if (n == 0)
    {
        return false;
    }

    // insertion sort, at most 3 values
    for (int i = 1; i < n; i++)
    {
        float x = v[i];
        int j = i - 1;

        while (j >= 0 && v[j] > x)
        {
            v[j + 1] = v[j];
            j--;
        }
        v[j + 1] = x;
    }

    out = v[n / 2];
    confirmed = ew::medianConfirmed(v, n, out);
    return true;
}

// Closing speed and spread (around the trend line) over the last TREND_WINDOW samples.
Kinematics computeKinematics()
{
    Kinematics k = {false, 0, false, 0, false, 0};

    float xs[TREND_WINDOW], ys[TREND_WINDOW];
    int n = 0;
    unsigned long oldest = 0;

    for (int i = TREND_WINDOW - 1; i >= 0; i--) // oldest first
    {
        if (i >= historyCount)
        {
            continue;
        }

        const DistanceSample &s = recentSample(i);

        if (!s.valid)
        {
            continue;
        }

        if (n == 0)
        {
            oldest = s.atMs;
        }

        xs[n] = (s.atMs - oldest) / 1000.0f;
        ys[n] = s.cm;
        n++;
    }

    ew::Trend trend = ew::fitTrend(xs, ys, n);

    if (!trend.valid)
    {
        return k;
    }

    k.hasSpeed = true;
    k.speedCms = trend.speedCms;
    k.hasSpread = true;
    k.spreadCm = trend.spreadCm;

    if (k.speedCms < -1.0f)
    {
        k.hasTtc = true;
        k.ttcS = ys[n - 1] / -k.speedCms;
    }

    return k;
}

void sendSample(const DistanceSample &s, const Kinematics &k)
{
    ew::JsonLine line("sample");
    line.unum("t", s.atMs);
    line.numOrNull("d_cm", s.valid, s.cm, 1);
    line.numOrNull("v_cms", k.hasSpeed, k.speedCms, 1);
    line.numOrNull("ttc_s", k.hasTtc, k.ttcS, 2);
    line.numOrNull("a_g", imuReadable, accForwardG, 3);
    line.str("motion", motionState);
    sendTelemetry(line);
}

// Every 100 ms: finish the previous ping, store it, report it, start the next one.
void sampleTick()
{
    unsigned long now = millis();

    if (now - lastSampleAt < SAMPLE_INTERVAL_MS)
    {
        return;
    }
    lastSampleAt = now;

    if (pingInFlight)
    {
        DistanceSample s = finishPing(now);
        pushHistory(s);
        sendSample(s, computeKinematics());
    }

    triggerPing();
    pingInFlight = true;
}

// =====================================================================
// Outputs
// =====================================================================
void outputsOff()
{
    digitalWrite(GREEN_LED, LOW);
    digitalWrite(RED_LED, LOW);
    digitalWrite(BUZZER_PIN, LOW);
}

void showVerdict(bool accepted)
{
    digitalWrite(RED_LED, accepted ? HIGH : LOW);
    digitalWrite(GREEN_LED, accepted ? LOW : HIGH);
    digitalWrite(BUZZER_PIN, accepted ? HIGH : LOW);

    warningOutputStartedAt = millis();
    warningOutputActive = true;
    warningBuzzerActive = accepted;
}

void updateWarningOutputs()
{
    if (!warningOutputActive)
    {
        return;
    }

    unsigned long elapsed = millis() - warningOutputStartedAt;

    if (warningBuzzerActive && elapsed >= BUZZER_DURATION_MS)
    {
        digitalWrite(BUZZER_PIN, LOW);
        warningBuzzerActive = false;
    }

    if (elapsed >= LED_DURATION_MS)
    {
        outputsOff();
        warningOutputActive = false;
        warningBuzzerActive = false;
    }
}

// =====================================================================
// Warning handling
// =====================================================================
void sendDecision(const ew::Warning &w, const ew::Verdict &v, const ew::Evidence &ev,
                  const Kinematics &k, const char *src, uint32_t latUs)
{
    bool v2 = (w.fmt == ew::FMT_V2);

    ew::JsonLine line("decision");
    line.unum("trial", trialCount);
    line.unum("t", millis());
    line.str("src", src);
    line.strOrNull("id", v2, w.id);
    line.unumOrNull("seq", v2, w.seq);
    line.str("fmt", ew::FORMAT_NAMES[w.fmt]);
    line.unumOrNull("claim_cm", v2, w.claimCm);
    line.str("mode", ew::MODE_NAMES[cfg.mode]);
    line.num("thr_cm", cfg.thrCm, 0);
    line.num("tol_cm", cfg.tolCm, 0);
    line.numOrNull("d_cm", ev.hasDistance, ev.distanceCm, 1);
    line.numOrNull("v_cms", k.hasSpeed, k.speedCms, 1);
    line.numOrNull("ttc_s", k.hasTtc, k.ttcS, 2);
    line.numOrNull("a_g", imuReadable, accForwardG, 3);
    line.str("motion", motionState);

    line.beginObject("checks");
    for (int i = 0; i < ew::CHK_COUNT; i++)
    {
        line.str(ew::CHECK_NAMES[i], ew::STATE_NAMES[v.checks[i]]);
    }
    line.endObject();

    line.str("decision", v.accept ? "ACCEPT" : "REJECT");
    line.str("reason", v.firstFail >= 0 ? ew::CHECK_NAMES[v.firstFail] : "");
    line.unum("lat_us", latUs);
    sendTelemetry(line);

    // Short human-readable summary for the Arduino Serial Monitor.
    Serial.printf("Trial %lu: %s%s%s | %s", trialCount,
                  v.accept ? "ACCEPT" : "REJECT",
                  v.firstFail >= 0 ? " - failed " : "",
                  v.firstFail >= 0 ? ew::CHECK_NAMES[v.firstFail] : "",
                  ew::FORMAT_NAMES[w.fmt]);
    if (v2)
    {
        Serial.printf(" seq %lu claim %lu cm", (unsigned long)w.seq, (unsigned long)w.claimCm);
    }
    if (ev.hasDistance)
    {
        Serial.printf(" | measured %.1f cm", ev.distanceCm);
    }
    else
    {
        Serial.print(" | no echo");
    }
    Serial.printf(" | %s | mode %s | %.2f ms\n", motionState, ew::MODE_NAMES[cfg.mode], latUs / 1000.0f);
}

void handlePacket()
{
    int packetSize = udp.parsePacket();

    if (packetSize <= 0)
    {
        return;
    }

    // Latency is measured from here: the packet has arrived and is being read.
    uint32_t arrivedUs = micros();

    int length = udp.read(incomingPacket, sizeof(incomingPacket) - 1);
    bool oversize = packetSize > (int)sizeof(incomingPacket) - 1;

    while (udp.available() > 0)
    {
        udp.read(); // drop anything that did not fit
    }

    if (length <= 0)
    {
        return;
    }

    incomingPacket[length] = '\0';

    // Ignore trailing newline/spaces (e.g. "FCW_WARN\n" from netcat).
    while (length > 0 &&
           (incomingPacket[length - 1] == '\n' ||
            incomingPacket[length - 1] == '\r' ||
            incomingPacket[length - 1] == ' '))
    {
        incomingPacket[--length] = '\0';
    }

    IPAddress senderIP = udp.remoteIP();
    uint16_t senderPort = udp.remotePort();

    // Discovery: a sender looking for this defender. Not a warning, not a trial.
    if (strcmp(incomingPacket, "FCW_HELLO") == 0)
    {
        udp.beginPacket(senderIP, senderPort);
        udp.print("FCW_HELLO_ACK");
        udp.endPacket();

        Serial.print("Discovery: sender at ");
        Serial.print(senderIP);
        Serial.println(" found this defender.");
        return;
    }

    // Network duplicate of the packet just handled: drop it.
    unsigned long nowMs = millis();

    if (!oversize &&
        (size_t)length == lastPacketLength &&
        senderIP == lastPacketFrom &&
        nowMs - lastPacketAt < DUPLICATE_WINDOW_MS &&
        memcmp(incomingPacket, lastPacket, (size_t)length) == 0)
    {
        duplicatesDropped++;
        Serial.printf("Network duplicate dropped (%lu so far).\n", duplicatesDropped);
        return;
    }

    if (!oversize)
    {
        memcpy(lastPacket, incomingPacket, (size_t)length);
        lastPacketLength = (size_t)length;
        lastPacketFrom = senderIP;
        lastPacketAt = nowMs;
    }

    // ---- decision (timed) ----
    bool verifyMac = ew::modeRuns(cfg.mode, ew::CHK_AUTH);
    ew::Warning w;

    if (oversize)
    {
        memset(&w, 0, sizeof(w));
        w.fmt = ew::FMT_BAD;
    }
    else
    {
        w = ew::parseWarning(incomingPacket, (size_t)length, FCW_SHARED_KEY, verifyMac);
    }

    Kinematics k = computeKinematics();

    ew::Evidence ev;
    ev.hasDistance = medianDistance(ev.distanceCm, ev.confirmed);
    if (!ev.hasDistance)
    {
        ev.distanceCm = 0;
    }
    ev.hasSpread = k.hasSpread;
    ev.spreadCm = k.spreadCm;
    ev.hasSpeed = k.hasSpeed;
    ev.speedCms = k.speedCms;
    ev.shock = (strcmp(motionState, "SHOCK") == 0);

    ew::Verdict v = ew::evaluate(w, cfg, ev, seenSeq);

    uint32_t latUs = micros() - arrivedUs;
    // ---- end of timed part ----

    trialCount++;

    // ACK first, so the sender's round-trip time is not inflated by serial output.
    // Keeps the original "ACK_FROM_ESP32" prefix, so old tools still work.
    udp.beginPacket(senderIP, senderPort);
    if (w.fmt == ew::FMT_V2)
    {
        udp.printf("ACK_FROM_ESP32,seq=%lu,decision=%s", (unsigned long)w.seq, v.accept ? "ACCEPT" : "REJECT");
    }
    else
    {
        udp.printf("ACK_FROM_ESP32,decision=%s", v.accept ? "ACCEPT" : "REJECT");
    }
    udp.endPacket();

    showVerdict(v.accept);

    char src[16];
    strncpy(src, senderIP.toString().c_str(), sizeof(src) - 1);
    src[sizeof(src) - 1] = '\0';

    sendDecision(w, v, ev, k, src, latUs);
}

// =====================================================================
// Commands from the dashboard (one per line)
//   MODE NONE|AUTH|US|FUSED   THR <cm>   TOL <cm>   TTC <s>   STATUS
// =====================================================================
void handleCommand(char *text)
{
    for (char *c = text; *c; c++)
    {
        if (*c >= 'a' && *c <= 'z')
        {
            *c = *c - 'a' + 'A';
        }
    }

    char *save = NULL;
    char *cmd = strtok_r(text, " \t", &save);
    char *arg = strtok_r(NULL, " \t", &save);

    if (cmd == NULL)
    {
        return;
    }

    if (strcmp(cmd, "STATUS") == 0)
    {
        sendConfig("hello");
        return;
    }

    bool changed = false;
    char problem[64] = "";

    if (strcmp(cmd, "MODE") == 0)
    {
        for (int m = 0; m < ew::MODE_COUNT; m++)
        {
            if (arg != NULL && strcmp(arg, ew::MODE_NAMES[m]) == 0)
            {
                cfg.mode = (ew::Mode)m;
                changed = true;
            }
        }
        if (!changed)
        {
            strcpy(problem, "MODE must be NONE, AUTH, US or FUSED");
        }
    }
    else if (strcmp(cmd, "THR") == 0 || strcmp(cmd, "TOL") == 0 || strcmp(cmd, "TTC") == 0)
    {
        char *end = NULL;
        float value = arg ? strtof(arg, &end) : 0;
        bool number = arg != NULL && end != arg && *end == '\0';

        if (strcmp(cmd, "THR") == 0 && number && value >= 5 && value <= 400)
        {
            cfg.thrCm = value;
            changed = true;
        }
        else if (strcmp(cmd, "TOL") == 0 && number && value >= 1 && value <= 200)
        {
            cfg.tolCm = value;
            changed = true;
        }
        else if (strcmp(cmd, "TTC") == 0 && number && value >= 0.5f && value <= 30)
        {
            cfg.ttcS = value;
            changed = true;
        }
        else
        {
            snprintf(problem, sizeof(problem), "%s value out of range", cmd);
        }
    }
    else
    {
        snprintf(problem, sizeof(problem), "Unknown command: %.40s", cmd);
    }

    if (changed)
    {
        saveSettings();
        sendConfig("config");
        Serial.printf("Settings: mode %s, threshold %.0f cm, tolerance %.0f cm\n",
                      ew::MODE_NAMES[cfg.mode], cfg.thrCm, cfg.tolCm);
    }
    else
    {
        logTelemetry("warn", problem);
    }
}

void readCommands()
{
    while (Serial.available() > 0)
    {
        char c = (char)Serial.read();

        if (c == '\n' || c == '\r')
        {
            if (commandLength > 0)
            {
                commandLine[commandLength] = '\0';
                handleCommand(commandLine);
                commandLength = 0;
            }
        }
        else if (commandLength < sizeof(commandLine) - 1)
        {
            commandLine[commandLength++] = c;
        }
    }
}

// =====================================================================
// Wi-Fi
// =====================================================================
void printNetwork()
{
    Serial.print("Wi-Fi connected to: ");
    Serial.println(WiFi.SSID());
    Serial.print("IP address: ");
    Serial.println(WiFi.localIP());
}

void connectWiFi()
{
    WiFi.mode(WIFI_STA);

    // Keep the radio always on. With power saving, warnings can be delayed
    // by ~100-300 ms or missed, which would distort the latency results.
    WiFi.setSleep(false);

    wifiMulti.addAP(HOME_SSID, HOME_PASS);
    wifiMulti.addAP(HOTSPOT_SSID, HOTSPOT_PASS);

    Serial.print("Connecting to Wi-Fi");

    while (wifiMulti.run(WIFI_CONNECT_TIMEOUT_MS) != WL_CONNECTED)
    {
        Serial.print(".");
    }

    Serial.println();
    printNetwork();

    udp.begin(UDP_PORT);

    Serial.print("UDP listening on port ");
    Serial.println(UDP_PORT);
}

// =====================================================================
// Setup
// =====================================================================
void setup()
{
    // Large transmit buffer: telemetry lines never make the loop wait.
    Serial.setTxBufferSize(2048);
    Serial.begin(115200);
    delay(200);

    Serial.println();
    Serial.printf("EchoWatch defender firmware %s\n", FW_VERSION);

    pinMode(TRIG_PIN, OUTPUT);
    digitalWrite(TRIG_PIN, LOW);
    pinMode(ECHO_PIN, INPUT);

    pinMode(GREEN_LED, OUTPUT);
    pinMode(RED_LED, OUTPUT);
    pinMode(BUZZER_PIN, OUTPUT);
    outputsOff();

    if (ew::selfTest())
    {
        Serial.println("HMAC-SHA256 self-test: PASS (RFC 4231)");
    }
    else
    {
        Serial.println("HMAC-SHA256 self-test: FAIL - signatures cannot be trusted!");
        logTelemetry("error", "HMAC self-test failed");
    }

    loadSettings();

    Wire.begin(21, 22);
    writeIMU(0x6B, 0x00); // wake up
    delay(100);

    Wire.beginTransmission(IMU_ADDR);
    Wire.write(0x75);
    Wire.endTransmission(false);
    Wire.requestFrom((int)IMU_ADDR, 1);

    if (Wire.available())
    {
        Serial.print("IMU WHO_AM_I: 0x");
        Serial.println(Wire.read(), HEX);
    }
    else
    {
        Serial.println("Could not read IMU WHO_AM_I.");
        logTelemetry("warn", "IMU not found - motion check will use ultrasonic only");
    }

    calibrateIMU();

    connectWiFi();

    attachInterrupt(digitalPinToInterrupt(ECHO_PIN), onEchoChange, CHANGE);

    Serial.printf("Filter: mode %s, threshold %.0f cm, tolerance %.0f cm\n",
                  ew::MODE_NAMES[cfg.mode], cfg.thrCm, cfg.tolCm);
    Serial.println("Defender v2 listening for warnings.");

    sendConfig("hello");
}

// =====================================================================
// Main loop
// =====================================================================
void loop()
{
    updateWarningOutputs();
    readCommands();

    if (WiFi.status() != WL_CONNECTED)
    {
        Serial.println("Wi-Fi lost - reconnecting...");
        logTelemetry("warn", "Wi-Fi lost - reconnecting");

        if (wifiMulti.run(WIFI_CONNECT_TIMEOUT_MS) == WL_CONNECTED)
        {
            printNetwork();
            udp.stop();
            udp.begin(UDP_PORT);
            logTelemetry("info", "Wi-Fi reconnected");
            sendConfig("hello");
        }

        return;
    }

    handlePacket();
    pollIMU();
    sampleTick();
}
