import { store, on } from "../store.js";
import { CHECKS, MODES } from "../protocol.js";
import { createRadar } from "../radar.js";
import { lineChart } from "../charts.js";
import { $, h, icon, clock, f1, f0, latText, modeLabel, modeShort, scenarioLabel, decisionTag, reasonText, checkDetail, throttleFrame } from "../util.js";

const WINDOW_S = 60;

export function initLive() {
  const radar = createRadar($("#radar"));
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
      series: [{ name: "Distance", color: "var(--s1)", points }],
      xDomain: [-WINDOW_S, 0],
      yMax: 250,
      yLabel: "cm",
      xFormat: (v, long) => (long ? `${Math.abs(v).toFixed(1)} s ago` : v === 0 ? "now" : `${v}s`),
      yFormat: (v, long) => (long ? `${f1(v)} cm` : String(v)),
      refs: [{ y: thr, label: `THRESHOLD ${f0(thr)} cm` }],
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
    radar.setObstacle(s.d_cm);
    radar.setTrail(store.live.samples);
    setGauges(s);
  }, 90);

  on("sample", () => { drawSample(); drawChart(); });

  on("decision", t => {
    // verdict banner
    verdict.className = `verdict ${t.decision === "ACCEPT" ? "accept" : "reject"}`;
    void verdict.offsetWidth;
    verdict.classList.add("flash");
    const iconEl = $(".verdict-icon", verdict);
    iconEl.replaceChildren(icon(t.decision === "ACCEPT" ? "warn" : "shield"));
    $("#verdict-title").textContent = t.decision === "ACCEPT" ? "FORWARD COLLISION WARNING" : "WARNING FILTERED";
    $("#verdict-reason").textContent = reasonText(t);
    $("#verdict-trial").textContent = t.trial ?? "—";
    $("#verdict-scenario").textContent = t.scenario ? scenarioLabel(t.scenario) : t.sent_scenario ? `${scenarioLabel(t.sent_scenario)} (not recorded)` : "Unlabelled";
    $("#verdict-mode").textContent = modeShort(t.mode);
    $("#verdict-latency").textContent = latText(t.lat_ms) + (t.lat_src === "host" ? "*" : "");
    $("#verdict-latency").title = t.lat_src === "host" ? "Measured on the PC from serial timing (approximate)" : "Measured on the ESP32";

    renderChecks(t);
    radar.setDecision(t);
    if (!store.live.samples.length) { radar.setObstacle(t.d_cm); setGauges(t); }
    renderFeed();
    drawChart();
  });

  on("device", node => {
    if (node !== "defender") return;
    const d = store.device.defender;
    if (d.thr_cm) radar.setThreshold(d.thr_cm);
    $("#g-mode").textContent = d.mode ? modeShort(d.mode) : "—";
    $("#g-mode-sub").textContent = d.mode ? `${modeLabel(d.mode)} · threshold ${f0(d.thr_cm)} cm` : "threshold —";
    if (!store.live.lastDecision) renderChecks(null);
    if (!d.connected && !store.demo) resetVerdict();
  });

  on("trials", renderFeed);
  renderFeed();
}

function resetVerdict() {
  const v = $("#verdict");
  v.className = "verdict idle";
  $(".verdict-icon", v).replaceChildren(icon("scan"));
  $("#verdict-title").textContent = "MONITORING";
  $("#verdict-reason").textContent = "Waiting for a forward collision warning. Connect the defender or turn on Demo.";
}

function setGauges(s) {
  $("#g-distance").textContent = s.d_cm === null || s.d_cm === undefined ? "no echo" : f1(s.d_cm);
  $("#g-distance-sub").textContent = s.d_cm === null || s.d_cm === undefined ? "HC-SR04 · nothing in range" : "HC-SR04 · cm";
  $("#g-speed").textContent = s.v_cms === null || s.v_cms === undefined ? "—" : f1(s.v_cms);
  $("#g-ttc").textContent = s.ttc_s === null || s.ttc_s === undefined ? "∞" : f1(s.ttc_s);
  const imu = $("#g-imu");
  imu.textContent = s.a_g === null || s.a_g === undefined ? "—" : `${s.a_g >= 0 ? "+" : ""}${s.a_g.toFixed(2)}`;
  imu.classList.toggle("shock", s.motion === "SHOCK");
  $("#g-imu-sub").textContent = `MPU-6050 · g${s.motion ? ` · ${s.motion.toLowerCase()}` : ""}`;
}

function renderChecks(t) {
  const mode = t?.mode || store.device.defender.mode || "FUSED";
  const active = new Set(MODES[mode]?.checks || []);
  const list = $("#check-list");
  list.replaceChildren(...CHECKS.map(c => {
    const inMode = active.has(c.id);
    const state = t ? t.checks[c.id] : null;
    const cls = !inMode ? "off" : state || "";
    const ic = state === "pass" ? "check" : state === "fail" ? "x" : "dash";
    const detail = t ? checkDetail(t, c.id, state, inMode) : inMode ? c.hint : "not used in this mode";
    return h("li", { class: cls, title: c.hint },
      h("span", { class: "check-icon" }, icon(ic)),
      h("div", {}, h("strong", {}, c.label), h("small", {}, detail)));
  }));
  $("#check-foot").textContent = `Mode: ${modeLabel(mode)}. ${mode === "LEGACY" ? "The original firmware checks proximity only." : "A warning is accepted only if every check in this mode passes."}`;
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
