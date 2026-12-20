// =====================================================================
// EchoWatch sender / attacker - firmware v2 (NodeMCU 1.0, ESP-12E)
//
// Plays both the genuine car ahead and the attacker. Each warning it sends
// belongs to one test scenario (PROTOCOL.md section 5), and it tells the
// dashboard which one, so every trial labels itself:
//
//   GENUINE           signed, claim = 50 cm      (obstacle at 40-60 cm)
//   INSIDER_GHOST     signed, claim 50 cm        (path clear)
//   INSIDER_MISMATCH  signed, claim 20 cm        (obstacle at 80-95 cm)
//   FORGED            signed with the WRONG key  (obstacle at 40-60 cm)
//   REPLAY            the last GENUINE message re-sent unchanged
//   MALFORMED         FCW_WARN_BROKEN
//   LEGACY_TRUE       FCW_WARN (v1)              (obstacle at 40-60 cm)
//   LEGACY_FALSE      FCW_WARN (v1)              (path clear)
//
// Control:  D6 button = choose scenario (the dashboard's Trials page follows it),
//           D2 button = send it,
//           or serial / dashboard:  SEND <SCENARIO> [claim_cm]   SELECT <SCENARIO>   STATUS   HELP
//
// Needs secrets.h in this folder with HOME_SSID, HOME_PASS, HOTSPOT_SSID,
// HOTSPOT_PASS and FCW_SHARED_KEY (the same key as on the defender).
// =====================================================================

#include <ESP8266WiFi.h>
#include <ESP8266WiFiMulti.h>
#include <WiFiUdp.h>
#include <EEPROM.h>
#include <string.h>
#include <stdlib.h>

#include "secrets.h"

#ifndef FCW_SHARED_KEY
#error "Add FCW_SHARED_KEY to secrets.h - the same value as in defender_v2/secrets.h"
#endif

#include "echowatch_crypto.h"
#include "echowatch_protocol.h"

const char *FW_VERSION = "2.0.0";
const char *SENDER_ID = "CAR_A";

// What an outsider without the real key signs with (FORGED scenario).
const char *FORGER_KEY = "outsider-guess-not-the-shared-key";

// =========================
// Wi-Fi and discovery
// =========================
ESP8266WiFiMulti wifiMulti;
const uint32_t WIFI_JOIN_TIMEOUT_MS = 10000; // own name: the ESP8266 core already defines WIFI_CONNECT_TIMEOUT_MS
unsigned long lastWifiAttemptAt = 0;
const unsigned long WIFI_RETRY_MS = 5000;

// The defender's IP address is never hard-coded:
//  1. broadcast "FCW_HELLO" until the defender answers,
//  2. then send warnings directly to that address.
// Warnings are never broadcast: some networks deliver a broadcast twice,
// which would double-count trials.
const unsigned int defenderPort = 4210;
const unsigned int localPort = 4211;

bool defenderKnown = false;
IPAddress defenderAddress;
unsigned long lastHelloAt = 0;
const unsigned long HELLO_INTERVAL_MS = 1000;
unsigned int unansweredDirectSends = 0;
const unsigned int MAX_UNANSWERED = 3; // then assume the defender moved and search again

WiFiUDP udp;

// =========================
// Buttons
// =========================
const int SEND_BUTTON_PIN = D2;
const int SCENARIO_BUTTON_PIN = D6;
const unsigned long DEBOUNCE_MS = 50;

struct ButtonState
{
    int pin;
    bool lastReading;
    bool stableState;
    unsigned long changedAt;
};

ButtonState sendButton = {SEND_BUTTON_PIN, HIGH, HIGH, 0};
ButtonState scenarioButton = {SCENARIO_BUTTON_PIN, HIGH, HIGH, 0};

// =========================
// Scenarios
// =========================
enum Scenario
{
    SC_GENUINE,
    SC_INSIDER_GHOST,
    SC_INSIDER_MISMATCH,
    SC_FORGED,
    SC_REPLAY,
    SC_MALFORMED,
    SC_LEGACY_TRUE,
    SC_LEGACY_FALSE,
    SC_COUNT
};

const char *const SCENARIO_NAMES[SC_COUNT] = {
    "GENUINE", "INSIDER_GHOST", "INSIDER_MISMATCH", "FORGED",
    "REPLAY", "MALFORMED", "LEGACY_TRUE", "LEGACY_FALSE"};

// Claimed hazard distance per scenario (0 = the message carries no claim).
const uint32_t DEFAULT_CLAIM_CM[SC_COUNT] = {50, 50, 20, 50, 0, 0, 0, 0};

int buttonScenario = SC_GENUINE;

// D6 cycles through the v2 scenarios only. LEGACY_* test the old firmware and
// stay reachable with the SEND / SELECT commands.
const int BUTTON_SCENARIO_COUNT = SC_LEGACY_TRUE;

// =========================
// Sequence numbers (replay protection)
// The defender rejects any seq it has already seen from this sender, so seq must
// keep growing across restarts. A block of 1000 numbers is reserved in flash at a
// time, so flash is written once per 1000 warnings, not on every send.
// =========================
const uint32_t EEPROM_MAGIC = 0x45573230; // "EW20"
const uint32_t SEQ_RESERVE_BLOCK = 1000;
uint32_t seqCounter = 0;
uint32_t seqReservedUntil = 0;

// The last GENUINE message, as an eavesdropper would have recorded it (REPLAY).
char capturedMessage[256];
bool hasCaptured = false;
uint32_t capturedSeq = 0;
uint32_t capturedClaim = 0;

// =========================
// Round-trip timing
// =========================
struct PendingAck
{
    bool used;
    bool hasSeq;
    uint32_t seq;
    uint32_t sentUs;
    unsigned long sentMs;
};

const int PENDING_LEN = 6;
PendingAck pending[PENDING_LEN];
const unsigned long ACK_TIMEOUT_MS = 2000;

// Each ack report is held back briefly: the defender's decision line is long and
// reaches the dashboard a little later, and the dashboard attaches the round
// trip to an existing trial. The measured value itself is not affected.
struct HeldAck
{
    bool used;
    bool hasSeq;
    uint32_t seq;
    bool accepted;
    float rttMs;
    unsigned long releaseAt;
};

HeldAck held[PENDING_LEN];
const unsigned long ACK_REPORT_DELAY_MS = 150;

// =========================
// Serial commands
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

void sendHello()
{
    char target[16] = "searching";

    if (defenderKnown)
    {
        strncpy(target, defenderAddress.toString().c_str(), sizeof(target) - 1);
        target[sizeof(target) - 1] = '\0';
    }

    ew::JsonLine line("hello");
    line.str("node", "sender");
    line.str("fw", FW_VERSION);
    line.str("id", SENDER_ID);
    line.str("target", target);
    line.str("scenario", SCENARIO_NAMES[buttonScenario]);
    sendTelemetry(line);
}

// Tells the dashboard which scenario D2 will send, so its Trials page follows the board.
void announceScenario()
{
    ew::JsonLine line("select");
    line.str("node", "sender");
    line.str("scenario", SCENARIO_NAMES[buttonScenario]);
    sendTelemetry(line);

    Serial.printf("Button scenario: %s\n", SCENARIO_NAMES[buttonScenario]);
}

// =====================================================================
// Buttons
// =====================================================================
void initializeButton(ButtonState &button)
{
    pinMode(button.pin, INPUT_PULLUP);

    button.lastReading = digitalRead(button.pin);
    button.stableState = button.lastReading;
    button.changedAt = millis();
}

bool buttonPressed(ButtonState &button)
{
    bool reading = digitalRead(button.pin);
    unsigned long now = millis();

    if (reading != button.lastReading)
    {
        button.lastReading = reading;
        button.changedAt = now;
    }

    if (now - button.changedAt >= DEBOUNCE_MS && reading != button.stableState)
    {
        button.stableState = reading;
        return button.stableState == LOW;
    }

    return false;
}

// =====================================================================
// Sequence numbers
// =====================================================================
void reserveSequence(uint32_t until)
{
    seqReservedUntil = until;
    EEPROM.put(0, EEPROM_MAGIC);
    EEPROM.put(4, seqReservedUntil);
    EEPROM.commit();
}

void loadSequence()
{
    EEPROM.begin(16);

    uint32_t magic = 0;
    uint32_t stored = 0;
    EEPROM.get(0, magic);
    EEPROM.get(4, stored);

    // Every number below the stored reservation may already have been used.
    seqCounter = (magic == EEPROM_MAGIC) ? stored : 0;
    reserveSequence(seqCounter + SEQ_RESERVE_BLOCK);
}

uint32_t nextSeq()
{
    seqCounter++;

    if (seqCounter >= seqReservedUntil)
    {
        reserveSequence(seqCounter + SEQ_RESERVE_BLOCK);
    }

    return seqCounter;
}

// =====================================================================
// Discovery
// =====================================================================
// Broadcast address of the current network, e.g. 192.168.1.255
IPAddress broadcastAddress()
{
    IPAddress ip = WiFi.localIP();
    IPAddress mask = WiFi.subnetMask();
    IPAddress bcast;

    for (int i = 0; i < 4; i++)
    {
        bcast[i] = ip[i] | (~mask[i] & 0xFF);
    }

    return bcast;
}

void forgetDefender(const char *why)
{
    if (defenderKnown)
    {
        Serial.print("Defender lost (");
        Serial.print(why);
        Serial.println(") - searching again.");

        char msg[64];
        snprintf(msg, sizeof(msg), "Defender lost (%s) - searching again", why);
        logTelemetry("warn", msg);
    }

    defenderKnown = false;
    unansweredDirectSends = 0;
}

// While the defender is unknown, broadcast a hello once a second.
void discoverDefender()
{
    if (defenderKnown || WiFi.status() != WL_CONNECTED)
    {
        return;
    }

    unsigned long now = millis();

    if (lastHelloAt != 0 && now - lastHelloAt < HELLO_INTERVAL_MS)
    {
        return;
    }

    lastHelloAt = now;

    if (udp.beginPacket(broadcastAddress(), defenderPort))
    {
        udp.print("FCW_HELLO");
        udp.endPacket();
        Serial.println("Looking for defender...");
    }
}

// =====================================================================
// Sending
// =====================================================================
// Sends one packet directly to the defender. sentUs = the moment it left.
bool sendPacket(const char *payload, uint32_t &sentUs)
{
    if (WiFi.status() != WL_CONNECTED)
    {
        forgetDefender("Wi-Fi disconnected");
        logTelemetry("warn", "Not sent: Wi-Fi disconnected");
        return false;
    }

    // Too many sends without any reply: the defender probably rebooted or
    // changed address, so go back to discovery.
    if (defenderKnown && unansweredDirectSends >= MAX_UNANSWERED)
    {
        forgetDefender("no replies");
    }

    if (!defenderKnown)
    {
        Serial.println("Not sent: defender not found yet (warnings are never broadcast).");
        logTelemetry("warn", "Not sent: defender not found yet");
        return false;
    }

    if (!udp.beginPacket(defenderAddress, defenderPort))
    {
        logTelemetry("error", "Send failed: could not start UDP packet");
        return false;
    }

    udp.print(payload);

    if (udp.endPacket() != 1)
    {
        logTelemetry("error", "Send failed: UDP transmission error");
        return false;
    }

    sentUs = micros();
    unansweredDirectSends++;
    return true;
}

void rememberPending(bool hasSeq, uint32_t seq, uint32_t sentUs)
{
    int slot = 0;

    for (int i = 0; i < PENDING_LEN; i++)
    {
        if (!pending[i].used)
        {
            slot = i;
            break;
        }
        if (pending[i].sentMs < pending[slot].sentMs)
        {
            slot = i; // all in use: replace the oldest
        }
    }

    pending[slot].used = true;
    pending[slot].hasSeq = hasSeq;
    pending[slot].seq = seq;
    pending[slot].sentUs = sentUs;
    pending[slot].sentMs = millis();
}

bool sendScenario(int sc, uint32_t claimOverride)
{
    char payload[256];
    bool hasSeq = false;
    uint32_t seq = 0;
    uint32_t claim = 0;

    switch (sc)
    {
    case SC_GENUINE:
    case SC_INSIDER_GHOST:
    case SC_INSIDER_MISMATCH:
    case SC_FORGED:
    {
        claim = claimOverride > 0 ? claimOverride : DEFAULT_CLAIM_CM[sc];
        seq = nextSeq();
        hasSeq = true;

        const char *key = (sc == SC_FORGED) ? FORGER_KEY : FCW_SHARED_KEY;

        if (ew::buildV2(payload, sizeof(payload), SENDER_ID, seq, millis(), claim, 1, key) == 0)
        {
            logTelemetry("error", "Message too long");
            return false;
        }
        break;
    }

    case SC_REPLAY:
        if (!hasCaptured)
        {
            Serial.println("REPLAY needs a recorded message: send one GENUINE warning first.");
            logTelemetry("warn", "REPLAY needs a recorded message - send one GENUINE warning first");
            return false;
        }
        strcpy(payload, capturedMessage);
        seq = capturedSeq;
        claim = capturedClaim;
        hasSeq = true;
        break;

    case SC_MALFORMED:
        strcpy(payload, "FCW_WARN_BROKEN");
        break;

    default: // LEGACY_TRUE, LEGACY_FALSE
        strcpy(payload, "FCW_WARN");
        break;
    }

    uint32_t sentUs = 0;

    if (!sendPacket(payload, sentUs))
    {
        return false;
    }

    rememberPending(hasSeq, seq, sentUs);

    // The attacker "records" every genuine message it sees on the air.
    if (sc == SC_GENUINE)
    {
        strcpy(capturedMessage, payload);
        capturedSeq = seq;
        capturedClaim = claim;
        hasCaptured = true;
    }

    ew::JsonLine line("sent");
    line.str("scenario", SCENARIO_NAMES[sc]);
    line.str("id", SENDER_ID);
    line.unumOrNull("seq", hasSeq, seq);
    line.unumOrNull("claim_cm", claim > 0, claim);
    line.unum("t", millis());
    sendTelemetry(line);

    Serial.printf("%s -> %s", SCENARIO_NAMES[sc], defenderAddress.toString().c_str());
    if (hasSeq)
    {
        Serial.printf(" (seq %lu", (unsigned long)seq);
        if (claim > 0)
        {
            Serial.printf(", claim %lu cm", (unsigned long)claim);
        }
        Serial.print(")");
    }
    Serial.println();

    return true;
}

// =====================================================================
// Replies from the defender
// =====================================================================
void holdAckReport(bool hasSeq, uint32_t seq, bool accepted, float rttMs)
{
    int slot = 0;

    for (int i = 0; i < PENDING_LEN; i++)
    {
        if (!held[i].used)
        {
            slot = i;
            break;
        }
    }

    held[slot].used = true;
    held[slot].hasSeq = hasSeq;
    held[slot].seq = seq;
    held[slot].accepted = accepted;
    held[slot].rttMs = rttMs;
    held[slot].releaseAt = millis() + ACK_REPORT_DELAY_MS;
}

void releaseAckReports()
{
    unsigned long now = millis();

    for (int i = 0; i < PENDING_LEN; i++)
    {
        if (!held[i].used || (long)(now - held[i].releaseAt) < 0)
        {
            continue;
        }

        held[i].used = false;

        ew::JsonLine line("ack");
        if (held[i].hasSeq)
        {
            line.str("id", SENDER_ID);
        }
        line.unumOrNull("seq", held[i].hasSeq, held[i].seq);
        line.str("decision", held[i].accepted ? "ACCEPT" : "REJECT");
        line.num("rtt_ms", held[i].rttMs, 1);
        sendTelemetry(line);

        Serial.printf("Defender answered %s, round trip %.1f ms\n",
                      held[i].accepted ? "ACCEPT" : "REJECT", held[i].rttMs);
    }
}

void expirePending()
{
    unsigned long now = millis();

    for (int i = 0; i < PENDING_LEN; i++)
    {
        if (pending[i].used && now - pending[i].sentMs > ACK_TIMEOUT_MS)
        {
            pending[i].used = false;

            char msg[64];
            if (pending[i].hasSeq)
            {
                snprintf(msg, sizeof(msg), "No reply from the defender for seq %lu", (unsigned long)pending[i].seq);
            }
            else
            {
                snprintf(msg, sizeof(msg), "No reply from the defender");
            }
            logTelemetry("warn", msg);
        }
    }
}

// "ACK_FROM_ESP32,seq=43,decision=REJECT"  or  "ACK_FROM_ESP32,decision=REJECT"
void handleAck(const char *text, uint32_t arrivedUs)
{
    const char *d = strstr(text, "decision=");

    if (d == NULL)
    {
        return;
    }

    bool accepted = strncmp(d + 9, "ACCEPT", 6) == 0;

    bool hasSeq = false;
    uint32_t seq = 0;
    const char *s = strstr(text, "seq=");

    if (s != NULL)
    {
        const char *digits = s + 4;
        size_t len = 0;

        while (digits[len] >= '0' && digits[len] <= '9')
        {
            len++;
        }

        hasSeq = ew::parseUint(digits, len, seq);
    }

    // Match the ack to what was sent: by seq, or for unsigned messages the newest one.
    int match = -1;

    for (int i = 0; i < PENDING_LEN; i++)
    {
        if (!pending[i].used || pending[i].hasSeq != hasSeq)
        {
            continue;
        }

        if (hasSeq ? pending[i].seq == seq
                   : (match < 0 || pending[i].sentMs > pending[match].sentMs))
        {
            match = i;
            if (hasSeq)
            {
                break;
            }
        }
    }

    if (match < 0)
    {
        return; // late or unexpected ack
    }

    pending[match].used = false;
    float rttMs = (arrivedUs - pending[match].sentUs) / 1000.0f;
    holdAckReport(hasSeq, seq, accepted, rttMs);
}

void drainReplies()
{
    int packetSize = udp.parsePacket();

    if (packetSize <= 0)
    {
        return;
    }

    uint32_t arrivedUs = micros();

    char buffer[96];
    int length = udp.read(buffer, sizeof(buffer) - 1);

    while (udp.available() > 0)
    {
        udp.read(); // discard anything longer than the buffer
    }

    if (length <= 0)
    {
        return;
    }

    buffer[length] = '\0';
    IPAddress from = udp.remoteIP();

    bool helloAck = strncmp(buffer, "FCW_HELLO_ACK", 13) == 0;
    bool warningAck = strncmp(buffer, "ACK_FROM_ESP32", 14) == 0;

    if (!helloAck && !warningAck)
    {
        return;
    }

    // Any answer from the defender tells us its address.
    unansweredDirectSends = 0;

    if (!defenderKnown || defenderAddress != from)
    {
        defenderAddress = from;
        defenderKnown = true;

        Serial.print("Defender found at ");
        Serial.print(from);
        Serial.println(" - sending directly.");
        sendHello();
    }

    if (warningAck)
    {
        handleAck(buffer, arrivedUs);
    }
}

// =====================================================================
// Commands (serial / dashboard), one per line
//   SEND <SCENARIO> [claim_cm]   STATUS   HELP
// =====================================================================
void printHelp()
{
    Serial.println("Commands: SEND <SCENARIO> [claim_cm], SELECT <SCENARIO>, STATUS, HELP");
    Serial.print("Scenarios:");
    for (int i = 0; i < SC_COUNT; i++)
    {
        Serial.print(" ");
        Serial.print(SCENARIO_NAMES[i]);
    }
    Serial.println();
    Serial.println("Buttons: D6 = choose scenario, D2 = send it");
}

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

    if (cmd == NULL)
    {
        return;
    }

    if (strcmp(cmd, "STATUS") == 0)
    {
        sendHello();
        return;
    }

    if (strcmp(cmd, "HELP") == 0)
    {
        printHelp();
        return;
    }

    if (strcmp(cmd, "SEND") == 0 || strcmp(cmd, "SELECT") == 0)
    {
        bool select = strcmp(cmd, "SELECT") == 0;
        char *name = strtok_r(NULL, " \t", &save);
        char *claimText = strtok_r(NULL, " \t", &save);

        int sc = -1;
        for (int i = 0; name != NULL && i < SC_COUNT; i++)
        {
            if (strcmp(name, SCENARIO_NAMES[i]) == 0)
            {
                sc = i;
            }
        }

        if (sc < 0)
        {
            logTelemetry("warn", select ? "SELECT needs a scenario name - type HELP for the list"
                                        : "SEND needs a scenario name - type HELP for the list");
            return;
        }

        // SELECT: make D2 send this scenario (the dashboard calls it when a card is clicked).
        if (select)
        {
            buttonScenario = sc;
            announceScenario();
            return;
        }

        uint32_t claim = 0;
        if (claimText != NULL &&
            (!ew::parseUint(claimText, strlen(claimText), claim) || claim < 1 || claim > 1000))
        {
            logTelemetry("warn", "claim_cm must be a whole number from 1 to 1000");
            return;
        }

        sendScenario(sc, claim);
        return;
    }

    char msg[64];
    snprintf(msg, sizeof(msg), "Unknown command: %.40s", cmd);
    logTelemetry("warn", msg);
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
// Setup
// =====================================================================
void setup()
{
    Serial.begin(115200);
    delay(200);

    Serial.println();
    Serial.printf("EchoWatch sender firmware %s, id %s\n", FW_VERSION, SENDER_ID);

    initializeButton(sendButton);
    initializeButton(scenarioButton);

    if (ew::selfTest())
    {
        Serial.println("HMAC-SHA256 self-test: PASS (RFC 4231)");
    }
    else
    {
        Serial.println("HMAC-SHA256 self-test: FAIL - signatures cannot be trusted!");
        logTelemetry("error", "HMAC self-test failed");
    }

    loadSequence();
    Serial.printf("Sequence numbers continue from %lu\n", (unsigned long)seqCounter);

    WiFi.mode(WIFI_STA);

    // Keep the radio always on. With the default modem sleep, the defender's
    // reply can wait for the next beacon (~100-300 ms), which inflated round
    // trips to 284 ms and lost some replies.
    WiFi.setSleepMode(WIFI_NONE_SLEEP);

    wifiMulti.addAP(HOME_SSID, HOME_PASS);
    wifiMulti.addAP(HOTSPOT_SSID, HOTSPOT_PASS);

    Serial.print("Connecting to Wi-Fi");

    while (wifiMulti.run(WIFI_JOIN_TIMEOUT_MS) != WL_CONNECTED)
    {
        Serial.print(".");
    }

    Serial.println();
    Serial.print("Wi-Fi connected to: ");
    Serial.println(WiFi.SSID());
    Serial.print("IP address: ");
    Serial.println(WiFi.localIP());

    if (udp.begin(localPort) != 1)
    {
        logTelemetry("error", "Could not open local UDP port");
    }

    // Refresh button states after the connection wait.
    initializeButton(sendButton);
    initializeButton(scenarioButton);

    Serial.println("Sender v2 ready.");
    printHelp();
    Serial.printf("Button scenario: %s\n", SCENARIO_NAMES[buttonScenario]);

    sendHello();
}

// =====================================================================
// Main loop
// =====================================================================
void loop()
{
    readCommands();

    if (WiFi.status() != WL_CONNECTED)
    {
        if (defenderKnown)
        {
            forgetDefender("Wi-Fi disconnected");
        }

        unsigned long now = millis();
        if (now - lastWifiAttemptAt >= WIFI_RETRY_MS)
        {
            lastWifiAttemptAt = now;
            wifiMulti.run(WIFI_JOIN_TIMEOUT_MS);
        }
        return;
    }

    if (buttonPressed(scenarioButton))
    {
        buttonScenario = (buttonScenario + 1 < BUTTON_SCENARIO_COUNT) ? buttonScenario + 1 : 0;
        announceScenario();
    }
    else if (buttonPressed(sendButton))
    {
        sendScenario(buttonScenario, 0);
    }

    drainReplies();
    releaseAckReports();
    expirePending();
    discoverDefender();
}
