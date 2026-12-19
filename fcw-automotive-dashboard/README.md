# EchoWatch dashboard

Live monitoring and evaluation interface for the V2V forward collision warning plausibility filter
(ESP32 defender + ESP8266 sender). Plain HTML, CSS and JavaScript modules: no build step, works offline.

## Run it

1. Double-click **`start-dashboard.bat`**. It serves this folder at `http://localhost:8000` and opens the dashboard.
   Use **Chrome or Edge**: USB serial (Web Serial) only works in those browsers.
2. Connect from the **Setup** tab:
   * **Defender over USB**: *Connect USB*, then pick the ESP32's COM port (115200 baud).
   * **Defender over Wi-Fi**: enter the ESP32's IP and click *Connect Wi-Fi* (needs firmware v2, WebSocket on port 81).
   * **Sender (optional)**: *Connect USB* on the ESP8266 card, so the Trials tab can trigger scenarios.
3. No hardware? Turn on **Demo** (top right), or open `dashboard.html?demo`. Every simulated trial is tagged *SIM*.

Opening `dashboard.html` directly as a file does not work: browsers block ES modules on `file://`.

## Tabs

| Tab | Purpose |
|---|---|
| **Monitor** | Verdict and reason, verification chain, live sensor view (measured vs claimed vs threshold), live readings, distance trace, received warnings |
| **Trials** | Pick a scenario, follow its physical setup, record labelled trials (once or auto-run); progress per scenario × mode |
| **Results** | H1 verdict, TAR/TRR with 95 % Wilson CIs, confusion matrix, mode comparison, per-scenario table, latency, threshold sensitivity, CSV/JSON/Markdown/LaTeX export |
| **Setup** | Connections, filter mode / threshold / tolerance, raw console with command input, stored data |

## Live sensor view

`js/sensor-stage.js` draws the 2D canvas view (`js/sensor-view.js`) first, then loads the 3D view
(`js/sensor-view-3d.js`, three.js from `vendor/three/`) and swaps it in when it is ready. If WebGL or the
model fails to load, the 2D view stays. Add `?flat` to the URL to force the 2D view.

* The vehicle in our lane sits at the **measured** distance. `js/sensor-track.js` filters the raw readings
  (30 cm gate, 3 consistent readings to accept a jump, median of the last 3) and a damped spring moves the car.
* The hazard **claimed** by a warning is drawn as a translucent silhouette.
* Side-lane traffic is decoration. It moves into our lane only beyond the sensor's range and only while the
  sensor sees nothing, so the scene never shows a car inside the beam that the sensor missed.
* The vehicle model is `assets/models/*.glb`; the view scales it to the scene.

## Firmware compatibility

* **Current (v1) firmware** works now over USB serial. The dashboard reads its text output
  (`RESULT: ACCEPTED …`) and records trials as mode *Legacy* (format and proximity checks only).
  v1 reads the sensor only when a warning arrives, so the live view updates once per warning.
* **v2 firmware** (next step) streams JSON telemetry, including about 10 distance readings per second,
  and accepts commands. The contract is in [`docs/PROTOCOL.md`](docs/PROTOCOL.md).
  `js/demo.js` is the reference implementation of the filter logic.

Data is stored in the browser (localStorage). Export sessions you want to keep.
The previous dashboard is kept in `legacy-v1/` and can be deleted.
