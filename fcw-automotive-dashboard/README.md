# FCW Defender dashboard

Live monitoring and evaluation interface for the V2V forward collision warning plausibility filter
(ESP32 defender + ESP8266 sender).

## Run it

1. Double-click **`start-dashboard.bat`**. It serves this folder at `http://localhost:8000` and opens the dashboard.
   Use **Chrome or Edge**: USB serial (Web Serial) only works in those browsers.
2. Connect from the **Device** tab:
   * **Defender over USB**: *Connect USB serial*, then pick the ESP32's COM port (115200 baud).
   * **Defender over Wi-Fi**: enter the ESP32's IP and click *Connect Wi-Fi* (needs firmware v2, WebSocket on port 81).
   * **Sender (optional)**: *Connect USB serial* on the ESP8266 card, so the Experiment tab can trigger scenarios.
3. No hardware? Turn on **Demo** (top right), or open `dashboard.html?demo`. Every simulated trial is tagged *SIM*.

Opening `dashboard.html` directly as a file does not work: browsers block ES modules on `file://`.

## Tabs

| Tab | Purpose |
|---|---|
| **Live** | Verdict banner, verification chain, top-down radar (measured vs claimed vs threshold), live gauges, distance trace |
| **Experiment** | Pick a scenario, follow its physical setup, record labelled trials; progress per scenario × mode |
| **Results** | H1 verdict, TAR/TRR with 95 % Wilson CIs, confusion matrix, mode comparison, per-scenario table, latency, threshold sensitivity, CSV/JSON/Markdown/LaTeX export |
| **Device** | Connections, filter mode / threshold / tolerance, raw console with command input, stored data |

## Firmware compatibility

* **Current (v1) firmware** works now over USB serial. The dashboard reads its text output
  (`RESULT: ACCEPTED …`) and records trials as mode *Legacy*. Use the *Legacy* scenarios.
* **v2 firmware** (next step) streams JSON telemetry and accepts commands. The contract is in
  [`docs/PROTOCOL.md`](docs/PROTOCOL.md). `js/demo.js` is the reference implementation of the filter logic.

Data is stored in the browser (localStorage). Export sessions you want to keep.
The previous dashboard is kept in `legacy-v1/` and can be deleted.
