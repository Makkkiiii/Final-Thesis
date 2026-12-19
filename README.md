<p align="center">
  <img src="fcw-automotive-dashboard/assets/logo.png" alt="EchoWatch logo" width="120">
</p>

<h1 align="center">EchoWatch</h1>

<p align="center"><b>Trust a collision warning only when your own sensor agrees.</b></p>

<p align="center">
  <img alt="ESP32" src="https://img.shields.io/badge/ESP32-defender-E7352C?logo=espressif&logoColor=white">
  <img alt="ESP8266" src="https://img.shields.io/badge/ESP8266-sender-E7352C?logo=espressif&logoColor=white">
  <img alt="Arduino" src="https://img.shields.io/badge/Arduino-C%2B%2B-00979D?logo=arduino&logoColor=white">
  <img alt="Dashboard" src="https://img.shields.io/badge/Dashboard-HTML%20%7C%20CSS%20%7C%20JS-F7DF1E?logo=javascript&logoColor=black">
  <img alt="three.js" src="https://img.shields.io/badge/three.js-3D%20view-000000?logo=threedotjs&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-blue">
</p>

EchoWatch is the prototype for my bachelor's thesis:

> *Design, Development, and Evaluation of a Vehicle Security Focused Sensor-Based Filtering Mechanism for Reducing False Vehicle-to-Vehicle Forward Collision Warning Alerts Using Ultrasonic Proximity and Inertial Measurement Unit Braking-Motion Data, with Specific Attention to Driver Trust.*

An ESP32 receives vehicle-to-vehicle collision warnings and checks each one against its own ultrasonic and motion sensors before it is allowed to alert the driver. A browser dashboard shows every decision live and records labelled trials for the evaluation.

![EchoWatch dashboard, Monitor tab: a genuine hazard is confirmed by the sensor and accepted (demo mode)](fcw-automotive-dashboard/docs/images/live.png)

---

## Contents

- [The problem](#the-problem)
- [The idea](#the-idea)
- [How it works](#how-it-works)
- [Hardware](#hardware)
- [Repository structure](#repository-structure)
- [Getting started](#getting-started)
- [The dashboard](#the-dashboard)
- [Evaluation plan](#evaluation-plan)
- [Project status](#project-status)
- [Scope and ethics](#scope-and-ethics)
- [Credits](#credits)
- [License](#license)

---

## The problem

Connected vehicles warn each other about hazards over **vehicle-to-vehicle (V2V)** communication.
A **forward collision warning (FCW)** tells the driver that a car ahead is braking or that an obstacle is close.

But a warning can be **well-formed and still be false**:

- a faulty or compromised vehicle can broadcast a hazard that does not exist (a "ghost" car);
- an attacker can forge or replay warnings;
- message authentication proves *who* sent a warning, **not whether it is physically true**. A compromised vehicle that holds valid keys can still lie.

Repeated false alarms make drivers **stop trusting** the system, and then they may ignore the real ones.

## The idea

Before alerting the driver, the receiving vehicle checks every incoming warning **against its own sensors**:

| Local evidence | Sensor | What it tells us |
|---|---|---|
| Is anything actually ahead? | HC-SR04 ultrasonic | distance to the nearest object |
| Is the reading trustworthy? | MPU-6050 IMU | own motion, braking and shocks |

| Outcome | Condition | Output |
|---|---|---|
| ✅ **ACCEPT** | the warning matches the physical situation | 🔴 red LED + buzzer |
| 🛡️ **REJECT** | the warning contradicts the physical situation | 🟢 green LED, logged as suspicious |

The filter **works alongside** standard communication security (signatures, replay protection). It does not replace it.

## How it works

```mermaid
flowchart LR
    S["ESP8266<br/>Sender / attacker"] -- "UDP :4210<br/>FCW_WARN" --> D["ESP32<br/>Defender"]
    D -- "ACK" --> S
    U["HC-SR04<br/>ultrasonic"] --> D
    I["MPU-6050<br/>IMU"] --> D
    D --> O{"Plausible?"}
    O -- yes --> A["ACCEPT<br/>red LED + buzzer"]
    O -- no --> R["REJECT<br/>green LED"]
    D -- "USB serial or<br/>WebSocket :81" --> W["EchoWatch dashboard<br/>(browser)"]
```

1. The **sender** (ESP8266) transmits a forward collision warning over Wi-Fi (UDP).
2. The **defender** (ESP32) receives it and reads its own ultrasonic and IMU sensors.
3. It decides **ACCEPT** or **REJECT** and drives the LEDs and buzzer.
4. The **dashboard** shows every decision live and records the results for evaluation.

The decision is always made on the ESP32. The dashboard only displays and records it.

## Hardware

| Board | Role | Connected parts |
|---|---|---|
| **ESP32 Dev Module** | Defender (receiving vehicle) | HC-SR04, MPU-6050, red/green LEDs, buzzer |
| **ESP8266 (NodeMCU)** | Sender / attacker (other vehicle) | two push buttons |

<details>
<summary><b>Defender (ESP32) wiring</b></summary>

| Part | ESP32 pin | Notes |
|---|---|---|
| HC-SR04 TRIG | GPIO 5 | |
| HC-SR04 ECHO | GPIO 18 | use a voltage divider (5 V → 3.3 V) |
| MPU-6050 SDA | GPIO 21 | I²C address `0x68` |
| MPU-6050 SCL | GPIO 22 | |
| Red LED | GPIO 4 | warning **accepted** |
| Green LED | GPIO 2 | warning **rejected** |
| Buzzer | GPIO 17 | driven through a transistor |

</details>

<details>
<summary><b>Sender (ESP8266) wiring and controls</b></summary>

| Part | ESP8266 pin | Action |
|---|---|---|
| Send button | D2 → GND | send / start / stop |
| Mode button | D6 → GND | cycle mode |

| Mode | What D2 does |
|---|---|
| SINGLE | sends one `FCW_WARN` |
| BURST | sends 5 warnings, 250 ms apart |
| REPEAT | starts/stops a warning every 2 s |
| INVALID | sends a malformed `FCW_WARN_BROKEN` |

Serial commands (115200 baud): `1` single · `2` burst · `3` repeat · `4` invalid · `0` stop.

> **Tip:** a four-leg tactile switch has two internally connected pairs of legs. Wire one leg from *each* pair, otherwise the pin is permanently grounded.

</details>

## Repository structure

```text
Final-Thesis/
├── README.md
├── LICENSE
├── test_attacker.py              # send one FCW_WARN from a PC (UDP test)
└── fcw-automotive-dashboard/
    ├── dashboard.html            # the EchoWatch dashboard (open through a local server)
    ├── index.html                # redirects to dashboard.html
    ├── start-dashboard.bat       # Windows: serve + open in one click
    ├── css/                      # design tokens, layout, views, charts
    ├── js/                       # app, connections, protocol parser, demo simulator, views
    │   ├── sensor-view-3d.js     # 3D live sensor view (three.js)
    │   ├── sensor-view.js        # 2D canvas fallback of the same view
    │   └── sensor-track.js       # smooths raw distance readings (gate + median)
    ├── assets/                   # logo, icons, Geist font, 3D vehicle model
    ├── vendor/three/             # three.js, bundled so the dashboard works offline
    ├── esp-code/
    │   ├── defender.ino          # ESP32 defender firmware
    │   └── attacker.ino          # ESP8266 sender/attacker firmware
    ├── docs/
    │   ├── PROTOCOL.md           # telemetry & control protocol (v2)
    │   └── images/               # screenshots
    └── legacy-v1/                # first version of the dashboard
```

There is no build step: the dashboard is plain HTML, CSS and JavaScript modules.

## Getting started

### 1. Flash the boards

1. Install the **Arduino IDE** with the **ESP32** and **ESP8266** board packages.
2. In both sketches, replace `"WIFI"` / `"PASSWORD"` with your network's details. **Never commit real credentials.**
3. Flash `esp-code/defender.ino` to the ESP32 (*ESP32 Dev Module*) and note the IP address it prints.
4. In `esp-code/attacker.ino`, set `defenderIP` to that address, then flash it to the ESP8266.

> All devices must be on the **same Wi-Fi network / subnet**.

### 2. Run the dashboard

```bash
cd fcw-automotive-dashboard
python -m http.server 8000
```

Then open **<http://localhost:8000/dashboard.html>** in **Chrome or Edge**. On Windows you can also just double-click `start-dashboard.bat`.

- **Real hardware:** *Setup* tab → **Connect USB** → choose the ESP32's COM port. Close the Arduino Serial Monitor first.
- **No hardware:** turn on **Demo** (top right), or open `dashboard.html?demo`, to run the built-in simulator.

Opening `dashboard.html` directly as a file does not work, because browsers block JavaScript modules on `file://`.

### 3. Quick network test (optional)

```bash
python test_attacker.py   # sends one FCW_WARN to the defender and prints its ACK
```

## The dashboard

A browser-based monitoring and evaluation interface with four tabs:

| Tab | What it is for |
|---|---|
| 🚗 **Monitor** | the verdict with its reason, the verification checklist, the **live sensor view**, live readings (distance, closing speed, time to collision, IMU), the distance trace and the list of received warnings |
| 🧪 **Trials** | choose a test scenario, follow its physical setup, and record **labelled** trials, once or on auto-run |
| 📊 **Results** | hypothesis check, acceptance and rejection rates with 95 % confidence intervals, confusion matrix, mode comparison, per-scenario accuracy, decision latency and threshold sensitivity |
| ⚙️ **Setup** | USB / Wi-Fi connections, filter mode, threshold and tolerance, raw console, stored data |

**The live sensor view** is a 3D road scene seen from behind the defender:

- the vehicle in our lane is placed at the distance the ultrasonic sensor **measures**;
- the hazard **claimed** by the incoming warning is drawn as a translucent silhouette, so a ghost warning shows up as a car that is not there;
- the warning zone, the threshold line and the sonar beam show what the filter compares;
- traffic in the neighbouring lanes is only for context and never enters the beam unless the sensor sees it.

Raw readings are smoothed (a 30 cm gate, a 3-reading median and a damped spring) so the view does not jitter. If WebGL is not available, the dashboard falls back to a 2D version of the same view (also available with `dashboard.html?flat`).

Results can be exported as **CSV** or **JSON** (and imported again), and copied as ready-to-paste **Markdown / LaTeX** tables. Data is stored in the browser, so export the sessions you want to keep.

<table>
  <tr>
    <td width="50%"><img src="fcw-automotive-dashboard/docs/images/ghost.png" alt="Monitor tab: a ghost warning is rejected"></td>
    <td width="50%"><img src="fcw-automotive-dashboard/docs/images/trials.png" alt="Trials tab"></td>
  </tr>
  <tr>
    <td align="center"><sub>Monitor: a ghost warning claims a car at 50 cm, the sensor sees none, the warning is rejected</sub></td>
    <td align="center"><sub>Trials: labelled test scenarios</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="fcw-automotive-dashboard/docs/images/results.png" alt="Results tab"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>Results: metrics per filter mode</sub></td>
  </tr>
</table>

> Screenshots were taken in **demo mode** with **simulated** data. They are not experimental results.

## Evaluation plan

The filter is evaluated with repeatable desk-scale trials. Each trial is labelled with its correct outcome, and the following setups are compared:

| Filter mode | Checks applied |
|---|---|
| No filter *(baseline)* | every well-formed warning is shown |
| Signature only | message authentication + replay protection |
| Ultrasonic | + is an object physically within the threshold? |
| Ultrasonic + IMU | + does the claimed distance match the measurement, and are the readings stable? |

**Test scenarios:** genuine hazard · insider with a valid key inventing a hazard · insider lying about the distance · forged signature · replayed message · malformed packet.

**Metrics:**
- correct accept rate (TAR)
- correct reject rate (TRR)
- false accept rate (FAR)
- decision latency
- threshold sensitivity

**Target (H1):** ≥ 90 % of false warnings rejected, ≥ 90 % of genuine warnings accepted, and decision latency below 100 ms.

The full message and telemetry specification is in [`docs/PROTOCOL.md`](fcw-automotive-dashboard/docs/PROTOCOL.md).

## Project status

- [x] Sender / attacker firmware: 4 modes, debounced buttons, serial control
- [x] Defender firmware v1: distance-based filter, LEDs, buzzer, UDP ACK
- [x] Dashboard: Monitor, Trials, Results and Setup tabs, demo simulator, exports
- [x] 3D live sensor view with smoothed readings, ghost-hazard silhouette and a 2D fallback
- [x] Protocol specification for the firmware upgrade
- [ ] Defender firmware v2: signed messages (HMAC), replay protection, claim check, IMU-based checks, filter modes, WebSocket telemetry
- [ ] Defender firmware v2: continuous sensor stream (about 10 readings per second) so the live view follows real objects, and a threshold set from the dashboard
- [ ] Sender firmware v2: genuine and attack scenarios, signing, remote triggering
- [ ] Labelled experiments on hardware across all filter modes and thresholds
- [ ] Analysis and write-up

> With the current v1 firmware the defender reads its sensor only when a warning arrives, so the live view updates once per warning. The continuous view needs firmware v2.

## Scope and ethics

- **Desk-scale prototype.** The thresholds and distances are demonstration values, not real vehicle safety parameters.
- Testing is done **indoors** with harmless objects.
- The "attacker" is a **controlled, defensive simulation** on the project's own network.
- The filter checks **physical plausibility**. It cannot prove that a warning is true, and short-range sensors have known limitations.

## Credits

- [three.js](https://threejs.org/) (MIT License), bundled in `vendor/three/`, renders the 3D sensor view.
- [Geist](https://vercel.com/font) (SIL Open Font License), bundled in `assets/fonts/`, is the dashboard's typeface.

## License

Released under the [MIT License](LICENSE). Bundled third-party files keep their own licences (see [Credits](#credits)).
