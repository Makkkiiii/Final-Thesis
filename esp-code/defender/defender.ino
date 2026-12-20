#include <WiFi.h>
#include <WiFiMulti.h>
#include <WiFiUdp.h>
#include <Wire.h>
#include <string.h>

// =========================
// Wi-Fi settings
// =========================
// Network names and passwords live in secrets.h (same folder, never committed).
// The board joins whichever of the two networks is available.
#include "secrets.h"

WiFiMulti wifiMulti;
const uint32_t WIFI_CONNECT_TIMEOUT_MS = 10000;

WiFiUDP udp;
const unsigned int UDP_PORT = 4210;
char incomingPacket[255];

// =========================
// Pin setup
// =========================
const int TRIG_PIN = 5;
const int ECHO_PIN = 18;

const int GREEN_LED = 2;   // Rejected warning
const int RED_LED = 4;     // Accepted warning
const int BUZZER_PIN = 17; // Transistor -> buzzer

// =========================
// IMU setup
// =========================
const byte IMU_ADDR = 0x68;

// IMU calibration (done once at boot, board lying flat and still, chip facing up)
const float ACC_LSB_PER_G = 16384.0;   // +-2 g range (power-on default)
const float GYRO_LSB_PER_DPS = 131.0;  // +-250 deg/s range (power-on default)
const int CALIB_SAMPLES = 200;
const int CALIB_MAX_GYRO_SPREAD = 300; // raw units (~2.3 deg/s): more means the board moved

bool imuCalibrated = false;
float accOffX = 0, accOffY = 0, accOffZ = 0;
float gyroOffX = 0, gyroOffY = 0, gyroOffZ = 0;

// Desk-scale demo threshold only
const float CLOSE_DISTANCE_CM = 100.0;

// =========================
// Non-blocking output timers
// =========================
bool warningOutputActive = false;
bool warningBuzzerActive = false;

unsigned long warningOutputStartedAt = 0;

const unsigned long BUZZER_DURATION_MS = 500;
const unsigned long LED_DURATION_MS = 1000;

// =========================
// Utility functions
// =========================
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

// Averages CALIB_SAMPLES readings while the board is still.
// Accelerometer: X and Y should read 0 g and Z should read +1 g (gravity).
// Gyroscope: all three axes should read 0 deg/s.
void calibrateIMU()
{
    Serial.println("Calibrating IMU - keep the board flat and still...");

    long sumAx = 0, sumAy = 0, sumAz = 0;
    long sumGx = 0, sumGy = 0, sumGz = 0;
    int16_t minG[3] = {32767, 32767, 32767};
    int16_t maxG[3] = {-32768, -32768, -32768};
    int good = 0;

    for (int i = 0; i < CALIB_SAMPLES; i++)
    {
        int16_t ax, ay, az, gx, gy, gz;

        if (readIMU(ax, ay, az, gx, gy, gz))
        {
            sumAx += ax;
            sumAy += ay;
            sumAz += az;
            sumGx += gx;
            sumGy += gy;
            sumGz += gz;

            int16_t g[3] = {gx, gy, gz};
            for (int k = 0; k < 3; k++)
            {
                minG[k] = min(minG[k], g[k]);
                maxG[k] = max(maxG[k], g[k]);
            }

            good++;
        }

        delay(5);
    }

    if (good < CALIB_SAMPLES / 2)
    {
        Serial.println("IMU calibration FAILED (too few readings) - using raw values.");
        return;
    }

    accOffX = (float)sumAx / good;
    accOffY = (float)sumAy / good;
    accOffZ = (float)sumAz / good - ACC_LSB_PER_G; // keep +1 g of gravity on Z
    gyroOffX = (float)sumGx / good;
    gyroOffY = (float)sumGy / good;
    gyroOffZ = (float)sumGz / good;
    imuCalibrated = true;

    Serial.print("IMU calibrated from ");
    Serial.print(good);
    Serial.println(" samples.");

    Serial.print("ACC offsets (raw): ");
    Serial.print(accOffX, 0);
    Serial.print(", ");
    Serial.print(accOffY, 0);
    Serial.print(", ");
    Serial.println(accOffZ, 0);

    Serial.print("GYRO offsets (raw): ");
    Serial.print(gyroOffX, 0);
    Serial.print(", ");
    Serial.print(gyroOffY, 0);
    Serial.print(", ");
    Serial.println(gyroOffZ, 0);

    for (int k = 0; k < 3; k++)
    {
        if (maxG[k] - minG[k] > CALIB_MAX_GYRO_SPREAD)
        {
            Serial.println("WARNING: the board moved during calibration - press EN/RST to redo it.");
            break;
        }
    }
}

float readDistanceCM()
{
    digitalWrite(TRIG_PIN, LOW);
    delayMicroseconds(2);

    digitalWrite(TRIG_PIN, HIGH);
    delayMicroseconds(10);
    digitalWrite(TRIG_PIN, LOW);

    unsigned long duration = pulseIn(ECHO_PIN, HIGH, 30000UL);

    if (duration == 0)
    {
        return -1.0;
    }

    return (duration * 0.0343) / 2.0;
}

void buzzerOn()
{
    digitalWrite(BUZZER_PIN, HIGH);
}

void buzzerOff()
{
    digitalWrite(BUZZER_PIN, LOW);
}

void outputsOff()
{
    digitalWrite(GREEN_LED, LOW);
    digitalWrite(RED_LED, LOW);
    buzzerOff();
}

// =========================
// Output control
// =========================
void warningAccepted(float distance)
{
    digitalWrite(GREEN_LED, LOW);
    digitalWrite(RED_LED, HIGH);
    buzzerOn();

    warningOutputStartedAt = millis();
    warningOutputActive = true;
    warningBuzzerActive = true;

    Serial.println("RESULT: ACCEPTED - nearby obstacle supports warning.");
    Serial.print("Distance used: ");
    Serial.print(distance, 1);
    Serial.println(" cm");
}

void warningRejected(float distance)
{
    digitalWrite(RED_LED, LOW);
    digitalWrite(GREEN_LED, HIGH);
    buzzerOff();

    warningOutputStartedAt = millis();
    warningOutputActive = true;
    warningBuzzerActive = false;

    Serial.println("RESULT: REJECTED - no nearby obstacle supports warning.");

    if (distance < 0)
    {
        Serial.println("Distance used: No echo / unavailable");
    }
    else
    {
        Serial.print("Distance used: ");
        Serial.print(distance, 1);
        Serial.println(" cm");
    }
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
        buzzerOff();
        warningBuzzerActive = false;
    }

    if (elapsed >= LED_DURATION_MS)
    {
        outputsOff();

        warningOutputActive = false;
        warningBuzzerActive = false;
    }
}

// =========================
// Wi-Fi connection
// =========================
void connectWiFi()
{
    WiFi.mode(WIFI_STA);

    // Keep the radio always on. With the default power saving, broadcast
    // warnings can be delayed by ~100-300 ms or missed, which would distort
    // the latency results.
    WiFi.setSleep(false);

    wifiMulti.addAP(HOME_SSID, HOME_PASS);
    wifiMulti.addAP(HOTSPOT_SSID, HOTSPOT_PASS);

    Serial.print("Connecting to Wi-Fi");

    while (wifiMulti.run(WIFI_CONNECT_TIMEOUT_MS) != WL_CONNECTED)
    {
        Serial.print(".");
    }

    Serial.println();
    Serial.print("Wi-Fi connected to: ");
    Serial.println(WiFi.SSID());
    Serial.print("ESP32 IP: ");
    Serial.println(WiFi.localIP());

    udp.begin(UDP_PORT);

    Serial.print("UDP listening on port ");
    Serial.println(UDP_PORT);
}

// =========================
// Warning processing
// =========================
// Returns true if the warning was accepted.
bool processWarning()
{
    float distance = readDistanceCM();

    int16_t ax, ay, az, gx, gy, gz;
    bool imuOK = readIMU(ax, ay, az, gx, gy, gz);

    Serial.println("----- Local evidence -----");

    if (distance < 0)
    {
        Serial.println("Distance: No echo");
    }
    else
    {
        Serial.print("Distance: ");
        Serial.print(distance, 1);
        Serial.println(" cm");
    }

    if (imuOK)
    {
        Serial.print("ACC raw: ");
        Serial.print(ax);
        Serial.print(", ");
        Serial.print(ay);
        Serial.print(", ");
        Serial.println(az);

        Serial.print("GYRO raw: ");
        Serial.print(gx);
        Serial.print(", ");
        Serial.print(gy);
        Serial.print(", ");
        Serial.println(gz);

        if (imuCalibrated)
        {
            Serial.print("ACC calibrated (g): ");
            Serial.print((ax - accOffX) / ACC_LSB_PER_G, 3);
            Serial.print(", ");
            Serial.print((ay - accOffY) / ACC_LSB_PER_G, 3);
            Serial.print(", ");
            Serial.println((az - accOffZ) / ACC_LSB_PER_G, 3);

            Serial.print("GYRO calibrated (deg/s): ");
            Serial.print((gx - gyroOffX) / GYRO_LSB_PER_DPS, 2);
            Serial.print(", ");
            Serial.print((gy - gyroOffY) / GYRO_LSB_PER_DPS, 2);
            Serial.print(", ");
            Serial.println((gz - gyroOffZ) / GYRO_LSB_PER_DPS, 2);
        }
    }
    else
    {
        Serial.println("IMU read failed - using distance-only decision.");
    }

    // Existing distance-only rule is unchanged.
    // IMU readings are logged but do not affect this decision.
    if (distance > 0 && distance <= CLOSE_DISTANCE_CM)
    {
        warningAccepted(distance);
        return true;
    }

    warningRejected(distance);
    return false;
}

// =========================
// Setup
// =========================
void setup()
{
    Serial.begin(115200);

    pinMode(TRIG_PIN, OUTPUT);
    pinMode(ECHO_PIN, INPUT);

    pinMode(GREEN_LED, OUTPUT);
    pinMode(RED_LED, OUTPUT);
    pinMode(BUZZER_PIN, OUTPUT);

    outputsOff();

    Wire.begin(21, 22);

    writeIMU(0x6B, 0x00);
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
    }

    calibrateIMU();

    connectWiFi();

    Serial.println();
    Serial.println("Defender ready.");
    Serial.println("Waiting for FCW_WARN messages...");
}

// =========================
// Main loop
// =========================
void loop()
{
    updateWarningOutputs();

    if (WiFi.status() != WL_CONNECTED)
    {
        Serial.println("Wi-Fi lost - reconnecting...");

        if (wifiMulti.run(WIFI_CONNECT_TIMEOUT_MS) == WL_CONNECTED)
        {
            Serial.print("Wi-Fi reconnected to: ");
            Serial.println(WiFi.SSID());
            Serial.print("ESP32 IP: ");
            Serial.println(WiFi.localIP());
        }

        return;
    }

    int packetSize = udp.parsePacket();

    if (packetSize > 0)
    {
        int length = udp.read(
            incomingPacket,
            sizeof(incomingPacket) - 1);

        // Do not process an unsuccessful or empty read.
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

        // Remember the sender before anything else touches the UDP object.
        IPAddress senderIP = udp.remoteIP();
        uint16_t senderPort = udp.remotePort();

        // Discovery: a sender looking for this defender. Not a warning, so it
        // is answered and logged separately and never counted as a trial.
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

        Serial.println();
        Serial.print("Received from ");
        Serial.print(senderIP);
        Serial.print(": ");
        Serial.println(incomingPacket);

        const char *verdict;

        if (strcmp(incomingPacket, "FCW_WARN") == 0)
        {
            verdict = processWarning() ? "ACCEPT" : "REJECT";
        }
        else
        {
            Serial.println("Ignored: unrecognized message.");
            verdict = "IGNORED";
        }

        // ACK is sent after the decision so it can carry the verdict.
        // It keeps the original "ACK_FROM_ESP32" prefix, so old tools still work.
        udp.beginPacket(senderIP, senderPort);
        udp.print("ACK_FROM_ESP32,decision=");
        udp.print(verdict);
        udp.endPacket();
    }
}