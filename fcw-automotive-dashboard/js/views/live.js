import { store, on } from "../store.js";
import { CHECKS, MODES } from "../protocol.js";
import { createSensorStage } from "../sensor-stage.js";
import { lineChart } from "../charts.js";
import { $, h, icon, clock, f1, f0, latText, modeLabel, modeShort, scenarioLabel, decisionTag, reasonText, checkDetail, throttleFrame } from "../util.js";

const WINDOW_S = 60;

export function initLive() {
  const radar = createSensorStage($("#radar"), $("#sensor-live"));
  const chart = lineChart($("#dist-chart"), { height: 210 });
  const verdict = $("#verdict");

  renderChecks(null);

  const drawChart = throttleFrame(() => {
    const now = Date.now();
    const thr = store.device.defender.thr_cm ?? store.live.lastDecision?.thr_cm ?? 100;
    let points = store.live.samples
      .filter(s => now - s.at <= WINDOW_S * 1000)
      .map(s => [(s.at - now) / 1000, s.d_cm]);
    const recent = store.trials.filter(t => now - Date.parse(t.at) <= WINDOW_S * 1000);
    if (!points.length) {
      // legacy firmware streams no samples: plot the distance seen at each decision
      points = recent.map(t => [(Date.parse(t.at) - now) / 1000, t.d_cm]);
    }
    chart.update({
      series: [{ name: "Distance", color: "var(--ink)", points }],
      xDomain: [-WINDOW_S, 0],
      yMax: 250,
      yLabel: "cm",
      xFormat: (v, long) => (long ? `${Math.abs(v).toFixed(1)} s ago` : v === 0 ? "now" : `${v}s`),
      yFormat: (v, long) => (long ? `${f1(v)} cm` : String(v)),
      refs: [{ y: thr, label: `Threshold ${f0(thr)} cm` }],
      events: recent.map(t => ({
        x: (Date.parse(t.at) - now) / 1000,
        kind: t.decision === "ACCEPT" ? "accept" : "reject",
        label: `${t.decision} · ${t.scenario ? scenarioLabel(t.scenario) : t.fmt}`
      })),
      emptyText: "No distance readings yet",
      ariaLabel: "Measured distance over the last 60 seconds"
    });
  }, 250);
  setInterval(() => { if (!$("#view-live").hidden) drawChart(); }, 1000);

  const drawSample = throttleFrame(() => {
    const s = store.live.lastSample;
    if (!s) return;
    setGauges(s);
  }, 90);

  // every raw sample goes to the sensor view: its tracker needs the whole stream to filter glitches
  on("sample", s => { radar.setObstacle(s.d_cm); drawSample(); drawChart(); });

  on("decision", t => {
    // verdict banner
    verdict.className = `verdict ${t.decision === "ACCEPT" ? "accept" : "reject"}`;
    void verdict.offsetWidth;
    verdict.classList.add("flash");
    $("#verdict-title").textContent = t.decision === "ACCEPT" ? "Accepted" : "Rejected";
    $("#verdict-stamp").textContent = `${t.trial != null ? `No. ${t.trial} · ` : ""}${clock(t.at || Date.now())}`;
    $("#verdict-reason").textContent = reasonText(t);
    $("#verdict-trial").textContent = t.trial ?? "—";
    $("#verdict-scenario").textContent = t.scenario ? scenarioLabel(t.scenario) : t.sent_scenario ? `${scenarioLabel(t.sent_scenario)} (not recorded)` : "Unlabelled";
    $("#verdict-mode").textContent = modeShort(t.mode);
    $("#verdict-latency").textContent = latText(t.lat_ms) + (t.lat_src === "host" ? "*" : "");
    $("#verdict-latency").title = t.lat_src === "host" ? "Measured on the PC from serial timing (approximate)" : "Measured on the ESP32";

    renderChecks(t);
    radar.setDecision(t);
    if (!store.live.samples.length) { radar.setObstacle(t.d_cm, true); setGauges(t); }
    renderFeed();
    drawChart();
  });

  on("device", node => {
    if (node !== "defender") return;
    const d = store.device.defender;
    if (d.thr_cm) radar.setThreshold(d.thr_cm);
    $("#g-mode").textContent = d.mode ? modeShort(d.mode) : "—";
    $("#g-mode-sub").textContent = d.thr_cm != null ? `thr ${f0(d.thr_cm)} cm` : "";
    if (!store.live.lastDecision) renderChecks(null);
    if (!d.connected && !store.demo) resetVerdict();
  });

  on("trials", renderFeed);
  renderFeed();
}

function resetVerdict() {
  const v = $("#verdict");
  v.className = "verdict idle";
  $("#verdict-title").textContent = "Listening";
  $("#verdict-stamp").textContent = "—";
  $("#verdict-reason").textContent = "No warning received yet. Connect the defender in Setup, or switch on Demo.";
}

function setGauges(s) {
  const none = s.d_cm === null || s.d_cm === undefined;
  $("#g-distance").textContent = none ? "No echo" : f1(s.d_cm);
  $("#g-distance-sub").textContent = none ? "" : "cm";
  $("#g-speed").textContent = s.v_cms === null || s.v_cms === undefined ? "—" : f1(s.v_cms);
  const ttc = $("#g-ttc");
  ttc.textContent = s.ttc_s === null || s.ttc_s === undefined ? "∞" : f1(s.ttc_s);
  ttc.classList.toggle("warn", s.ttc_s != null && s.ttc_s < 2);
  const imu = $("#g-imu");
  imu.textContent = s.a_g === null || s.a_g === undefined ? "—" : `${s.a_g >= 0 ? "+" : ""}${s.a_g.toFixed(2)}`;
  imu.classList.toggle("shock", s.motion === "SHOCK");
  $("#g-imu-sub").textContent = `g${s.motion ? ` · ${s.motion.toLowerCase()}` : ""}`;
}

function renderChecks(t) {
  const mode = t?.mode || store.device.defender.mode || "FUSED";
  const active = new Set(MODES[mode]?.checks || []);
  const list = $("#check-list");
  list.replaceChildren(...CHECKS.map(c => {
    const inMode = active.has(c.id);
    const state = t ? t.checks[c.id] : null;
    const cls = !inMode ? "off" : state || "";
    const word = !inMode ? "Off" : state === "pass" ? "Pass" : state === "fail" ? "Fail" : state === "skip" ? "Skip" : "—";
    const detail = t ? checkDetail(t, c.id, state, inMode) : inMode ? "" : "not used in this mode";
    return h("li", { class: cls, title: c.hint },
      h("span", { class: "c-name" }, c.label),
      h("span", { class: "c-lead", "aria-hidden": "true" }),
      h("span", { class: "c-detail" }, detail),
      h("span", { class: "c-state" }, word));
  }));
  $("#check-foot").textContent = `${modeLabel(mode)} mode. ${mode === "LEGACY" ? "The original firmware checks proximity only." : "A warning is accepted only if every active check passes."}`;
}

function renderFeed() {
  const feed = $("#feed");
  const items = store.trials.slice(-25).reverse();
  $("#feed-count").textContent = `${store.trials.length} total`;
  if (!items.length) {
    feed.replaceChildren(h("li", { class: "empty" }, "No warnings received yet"));
    return;
  }
  feed.replaceChildren(...items.map(t =>
    h("li", { title: reasonText(t) },
      h("time", {}, clock(t.at)),
      decisionTag(t.decision),
      h("span", { class: "why" }, `${t.scenario || t.sent_scenario ? scenarioLabel(t.scenario || t.sent_scenario) : (t.fmt === "bad" ? "Malformed" : t.fmt.toUpperCase())} · ${t.d_cm === null ? "no echo" : `${f1(t.d_cm)} cm`}${t.source === "demo" ? " · sim" : ""}`),
      h("span", { class: "lat" }, latText(t.lat_ms)))
  ));
}
