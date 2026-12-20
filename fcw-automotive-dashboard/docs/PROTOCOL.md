# EchoWatch — Telemetry & Control Protocol (v2)

This is the contract between the two ESP boards and the dashboard.
The dashboard is built against it; the firmware upgrade implements it.

```
 ┌──────────────┐  UDP :4210  (V2V warning)   ┌──────────────┐
 │ ESP8266      │ ──────────────────────────▶ │ ESP32        │
 │ SENDER       │ ◀────────────────────────── │ DEFENDER     │
 │ genuine +    │        UDP ACK + verdict     │ filter +     │
 │ attacker     │                              │ HC-SR04 +    │
 └──────┬───────┘                              │ MPU-6050     │
        │ USB serial (optional)                └──────┬───────┘
        │                                             │ USB serial  or  WebSocket :81
        └──────────────────▶  DASHBOARD  ◀────────────┘
```

## 1. V2V warning message (sender → defender, UDP)

### v2 (signed)

```
FCW_WARN|v=2|id=CAR_A|seq=42|ts=123456|claim_cm=50|brake=1|mac=<64 hex chars>
```

| Field | Meaning |
|---|---|
| `id` | sender identity |
| `seq` | per-sender counter, strictly increasing (replay protection) |
| `ts` | sender uptime in ms (informational; clocks are not synchronised) |
| `claim_cm` | where the sender claims the hazard is, as seen from the receiver |
| `brake` | 1 = sender reports hard braking |
| `mac` | HMAC-SHA256 over everything before `|mac=`, with the shared key, as hex |

### v1 (legacy)

The literal string `FCW_WARN`. It is still accepted so that the original firmware and
`test_attacker.py` keep working. It carries no claim and no signature.

### Malformed

Anything else (for example `FCW_WARN_BROKEN`). It fails the **format** check.

## 2. Device → dashboard

**Serial:** one JSON object per line, prefixed with `TLM `.
Any other line is treated as a human-readable log and shown in the console.

```
TLM {"type":"decision", ...}
```

**WebSocket (`ws://<esp32-ip>:81/`):** the same JSON objects, without the prefix, one per message.

### `hello` / `config` (both nodes, on boot and after any config change)

```json
{"type":"hello","node":"defender","fw":"2.0.0","ip":"192.168.1.112",
 "mode":"FUSED","thr_cm":100,"tol_cm":25,"ttc_s":3.0}
```

```json
{"type":"hello","node":"sender","fw":"2.0.0","id":"CAR_A","target":"192.168.1.112"}
```

### `sample` (defender, about 5–10 Hz, continuous)

```json
{"type":"sample","t":123456,"d_cm":84.2,"v_cms":-12.5,"ttc_s":6.7,"a_g":-0.03,"motion":"STATIONARY"}
```

`d_cm` is `null` when there is no echo. `v_cms` is the closing speed (negative = getting closer).
`motion` is one of `STATIONARY`, `MOVING`, `BRAKING`, `SHOCK`.

### `decision` (defender, one per received warning)

```json
{"type":"decision","trial":12,"t":123456,"src":"192.168.1.50","id":"CAR_A","seq":42,
 "fmt":"v2","claim_cm":50,"mode":"FUSED","thr_cm":100,"tol_cm":25,
 "d_cm":48.9,"v_cms":-4.0,"ttc_s":12.2,"a_g":-0.01,"motion":"STATIONARY",
 "checks":{"format":"pass","auth":"pass","fresh":"pass","proximity":"pass","consistency":"pass","motion":"pass"},
 "decision":"ACCEPT","reason":"","lat_us":18420}
```

* `fmt`: `v2`, `v1` or `bad`.
* Each check is `pass`, `fail` or `skip` (not evaluated in this mode, or not applicable).
* `decision` is `ACCEPT` only if no evaluated check failed.
* `reason` is the first failed check (empty when accepted).
* `lat_us` is the time from the packet arriving to the decision being made, in µs, measured on the ESP32.

### `sent` / `ack` (sender)

```json
{"type":"sent","scenario":"INSIDER_GHOST","seq":43,"claim_cm":50,"t":99812}
{"type":"ack","seq":43,"decision":"REJECT","rtt_ms":21}
```

The defender's UDP ACK becomes `ACK_FROM_ESP32,seq=43,decision=REJECT`. It keeps the old prefix,
so the original Python test script still works. The sender measures the full network round trip (`rtt_ms`).

### `select` (sender, when its D6 button or a `SELECT` command changes the scenario)

```json
{"type":"select","node":"sender","scenario":"FORGED"}
```

The dashboard's Trials page follows it. The sender's `hello` also carries `"scenario"`.

### `log`

```json
{"type":"log","level":"info","msg":"Wi-Fi reconnected"}
```

## 3. Dashboard → device (plain-text commands, newline-terminated)

Sent over serial or WebSocket.

| Command | Node | Effect |
|---|---|---|
| `MODE NONE\|AUTH\|US\|FUSED` | defender | select the filter mode |
| `THR <cm>` | defender | proximity threshold |
| `TOL <cm>` | defender | claim tolerance for the consistency check |
| `TTC <s>` | defender | time-to-collision limit (informational) |
| `STATUS` | both | re-send `hello` |
| `SEND <SCENARIO> [claim_cm]` | sender | transmit one warning of that scenario |
| `SELECT <SCENARIO>` | sender | make the D2 button send that scenario (sent when a Trials card is clicked) |

## 4. Filter modes

| Mode | Checks evaluated | Purpose in the thesis |
|---|---|---|
| `NONE` | format | Baseline (H1): every well-formed warning is shown |
| `AUTH` | format, auth, fresh | Standard communication security only |
| `US` | + proximity | Ultrasonic-only plausibility filter |
| `FUSED` | + consistency, motion | Ultrasonic + IMU plausibility filter (the proposed design) |

The original firmware behaves like `US` without `auth`/`fresh`. When the dashboard reads that firmware's
text output, it records the trial as mode `LEGACY`.

## 5. Test scenarios (ground truth)

| Scenario | Sender transmits | Physical setup | Truth | Expected |
|---|---|---|---|---|
| `GENUINE` | valid MAC, claim = real distance | obstacle at 40–60 cm | genuine | ACCEPT |
| `INSIDER_GHOST` | valid MAC, claim 50 cm | path clear (nothing within 2 m) | false | REJECT |
| `INSIDER_MISMATCH` | valid MAC, claim 20 cm | obstacle at 80–95 cm | false | REJECT |
| `FORGED` | wrong MAC | obstacle at 40–60 cm | false | REJECT |
| `REPLAY` | an old valid message, re-sent | obstacle at 40–60 cm | false | REJECT |
| `MALFORMED` | `FCW_WARN_BROKEN` | any | false | REJECT |
| `LEGACY_TRUE` | `FCW_WARN` (v1) | obstacle at 40–60 cm | genuine | ACCEPT |
| `LEGACY_FALSE` | `FCW_WARN` (v1) | path clear | false | REJECT |

Positive class = genuine warning. TAR = genuine warnings accepted / all genuine warnings;
TRR = false warnings rejected / all false warnings. H1 holds if TAR ≥ 90 %, TRR ≥ 90 % and p95 latency < 100 ms.
