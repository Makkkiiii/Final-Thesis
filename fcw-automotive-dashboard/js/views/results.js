import { store, on, importTrials } from "../store.js";
import { SCENARIOS } from "../scenarios.js";
import { MODE_ORDER } from "../protocol.js";
import { confusion, latencyStats, labelled, h1Verdict, groupBy, pct, H1 } from "../metrics.js";
import { columnChart, histogram, lineChart } from "../charts.js";
import { $, h, modeShort, modeLabel, toast, download, throttleFrame, decisionTag } from "../util.js";

const ui = { session: "current", source: "hardware", mode: null };
let charts;

export function initResults() {
  charts = {
    modes: columnChart($("#mode-chart"), { height: 240 }),
    latency: histogram($("#lat-chart"), { height: 200 }),
    thr: lineChart($("#thr-chart"), { height: 200 })
  };
  $("#res-session").addEventListener("change", e => { ui.session = e.target.value; render(); });
  $("#res-source").addEventListener("change", e => { ui.source = e.target.value; render(); });
  $("#export-csv").addEventListener("click", exportCsv);
  $("#export-json").addEventListener("click", exportJson);
  $("#copy-md").addEventListener("click", () => copyTable("md"));
  $("#copy-latex").addEventListener("click", () => copyTable("latex"));
  $("#import-file").addEventListener("change", importFile);

  const r = throttleFrame(render, 400);
  on("trials", () => { if (!$("#view-results").hidden) r(); });
  on("sessions", renderSessionSelect);
  on("view", v => { if (v === "results") render(); });
  renderSessionSelect();
}

function renderSessionSelect() {
  const sel = $("#res-session");
  sel.replaceChildren(
    h("option", { value: "current", selected: ui.session === "current" }, "Current session"),
    h("option", { value: "all", selected: ui.session === "all" }, "All sessions"),
    ...store.sessions.map(s => h("option", { value: s.id, selected: ui.session === s.id }, s.name)));
}

function filtered() {
  return store.trials.filter(t => {
    if (ui.session === "current" && t.session !== store.sessionId) return false;
    if (ui.session !== "current" && ui.session !== "all" && t.session !== ui.session) return false;
    if (ui.source === "hardware" && t.source === "demo") return false;
    if (ui.source === "demo" && t.source !== "demo") return false;
    return true;
  });
}

function render() {
  const all = filtered();
  const lab = labelled(all);
  const modes = MODE_ORDER.filter(m => lab.some(t => t.mode === m));
  if (!modes.includes(ui.mode)) ui.mode = modes.includes("FUSED") ? "FUSED" : modes[modes.length - 1] || null;

  $("#res-sim-tag").hidden = !all.some(t => t.source === "demo");
  const seg = $("#res-mode");
  seg.replaceChildren(...modes.map(m => h("button", {
    type: "button", role: "radio", "aria-checked": String(m === ui.mode),
    onclick: () => { ui.mode = m; render(); }
  }, modeShort(m))));

  const sel = lab.filter(t => t.mode === ui.mode);
  renderH1(sel, lab, all);
  renderKpis(sel);
  renderConfusion(sel);
  renderModeChart(lab, modes);
  renderScenarioTable(lab, modes);
  renderLatency(sel);
  renderThreshold(sel);
}

function renderH1(sel, lab, all) {
  const b = $("#h1-banner");
  if (!lab.length) {
    b.className = "h1-banner na";
    const demoOnly = ui.source === "hardware" && store.trials.some(t => t.source === "demo");
    b.replaceChildren(h("div", {},
      h("div", { class: "h1-title" }, "No labelled trials in this selection"),
      h("div", { class: "h1-sub" }, demoOnly
        ? "Only simulated trials exist so far. Switch “Data” to “Simulated only” to preview, or record trials on the hardware."
        : `Use the Experiment tab: pick a scenario, start recording and send warnings. (${all.length} unlabelled decision${all.length === 1 ? "" : "s"} in this selection.)`)));
    return;
  }
  const v = h1Verdict(sel);
  const cls = v.overall === null ? "na" : v.overall ? "yes" : "no";
  b.className = `h1-banner ${cls}`;
  const parts = [
    `correct accept ${pct(v.c.tar.p)} (target ≥ ${H1.tar * 100}%)`,
    `correct reject ${pct(v.c.trr.p)} (target ≥ ${H1.trr * 100}%)`,
    `p95 latency ${v.lat.p95 === null ? "—" : `${v.lat.p95.toFixed(1)} ms`} (target < ${H1.latencyMs} ms)`
  ];
  b.replaceChildren(
    h("span", { class: `tag ${cls === "yes" ? "ok" : cls === "no" ? "bad" : "neutral"}` }, cls === "yes" ? "H1 supported" : cls === "no" ? "H1 not met" : "H1 needs both classes"),
    h("div", {},
      h("div", { class: "h1-title" }, `${modeLabel(ui.mode)} mode · ${sel.length} labelled trials`),
      h("div", { class: "h1-sub" }, parts.join(" · "))));
}

function kpi(label, value, sub, ok) {
  return h("div", { class: "kpi" },
    h("span", {}, label),
    h("strong", {}, value),
    h("small", {}, sub),
    ok === undefined ? null : h("span", { class: `tag ${ok === null ? "neutral" : ok ? "ok" : "bad"}` }, ok === null ? "No data" : ok ? "Meets target" : "Below target"));
}

function renderKpis(sel) {
  const c = confusion(sel);
  const lat = latencyStats(sel);
  const rtt = latencyStats(sel, "rtt_ms");
  const ci = w => (w.p === null ? `n = ${w.n}` : `95% CI ${pct(w.lo)} – ${pct(w.hi)} · ${w.k}/${w.n}`);
  $("#kpis").replaceChildren(
    kpi("Correct accept · TAR", pct(c.tar.p), ci(c.tar), c.tar.p === null ? null : c.tar.p >= H1.tar),
    kpi("Correct reject · TRR", pct(c.trr.p), ci(c.trr), c.trr.p === null ? null : c.trr.p >= H1.trr),
    kpi("False accept · FAR", pct(c.far.p), `false warnings shown to the driver · ${c.FP}/${c.far.n}`),
    kpi("Decision latency · p95", lat.p95 === null ? "—" : `${lat.p95.toFixed(1)} ms`, `median ${lat.median === null ? "—" : lat.median.toFixed(1)} ms · max ${lat.max === null ? "—" : lat.max.toFixed(1)} ms`, lat.p95 === null ? null : lat.p95 < H1.latencyMs),
    kpi("Network round trip · median", rtt.median === null ? "—" : `${rtt.median.toFixed(0)} ms`, rtt.n ? `p95 ${rtt.p95.toFixed(0)} ms · n = ${rtt.n}` : "needs v2 sender ACKs"));
}

function renderConfusion(sel) {
  const c = confusion(sel);
  $("#cm-mode").textContent = ui.mode ? modeLabel(ui.mode) : "";
  const box = $("#confusion");
  if (!c.n) { box.replaceChildren(h("p", { class: "muted" }, "No labelled trials for this mode.")); return; }
  const max = Math.max(c.TP, c.FN, c.FP, c.TN, 1);
  const cell = (n, name, good, rowTotal) => h("div", {
    class: `cell ${good ? "good" : "bad"}`,
    style: `background: color-mix(in srgb, var(--ink) ${Math.round((n / max) * 12)}%, var(--paper))`
  },
    h("strong", {}, String(n)),
    h("span", {}, name),
    h("small", {}, rowTotal ? `${pct(n / rowTotal)} of row` : "—"));
  const gT = c.TP + c.FN, fT = c.FP + c.TN;
  box.replaceChildren(h("div", { class: "cm", role: "table", "aria-label": "Confusion matrix" },
    h("div", { class: "h" }, ""), h("div", { class: "h" }, "Decided ACCEPT"), h("div", { class: "h" }, "Decided REJECT"),
    h("div", { class: "h rh" }, `Genuine (${gT})`), cell(c.TP, "✓ true accept", true, gT), cell(c.FN, "✗ false reject", false, gT),
    h("div", { class: "h rh" }, `False / spoofed (${fT})`), cell(c.FP, "✗ false accept", false, fT), cell(c.TN, "✓ true reject", true, fT)));
}

function renderModeChart(lab, modes) {
  const byMode = groupBy(lab, t => t.mode);
  const cats = modes.map(m => ({ id: m, label: modeShort(m) }));
  const vals = key => modes.map(m => {
    const c = confusion(byMode.get(m) || []);
    const w = c[key];
    return { v: w.p, lo: w.lo, hi: w.hi, n: w.n };
  });
  charts.modes.update({
    categories: cats,
    series: [
      { name: "Correct accept (TAR)", color: "var(--s1)", values: vals("tar") },
      { name: "Correct reject (TRR)", color: "var(--s2)", values: vals("trr") }
    ],
    target: { v: H1.tar },
    labels: false,
    ariaLabel: "Correct accept and correct reject rates per filter mode"
  });
  // table twin of the chart: every value readable without hovering
  const t = $("#mode-table");
  if (!modes.length) { t.replaceChildren(); return; }
  t.replaceChildren(
    h("thead", {}, h("tr", {}, h("th", {}, "Mode"), h("th", { class: "num" }, "TAR"), h("th", { class: "num" }, "TRR"), h("th", { class: "num" }, "n"))),
    h("tbody", {}, ...modes.map(m => {
      const c = confusion(byMode.get(m) || []);
      return h("tr", {}, h("td", {}, modeLabel(m)), h("td", { class: "num" }, pct(c.tar.p)), h("td", { class: "num" }, pct(c.trr.p)), h("td", { class: "num" }, String(c.n)));
    })));
}

function renderScenarioTable(lab, modes) {
  const table = $("#scenario-table");
  const scen = SCENARIOS.filter(s => lab.some(t => t.scenario === s.id));
  if (!scen.length) { table.replaceChildren(h("tbody", {}, h("tr", {}, h("td", { class: "empty" }, "No labelled trials yet.")))); return; }
  table.replaceChildren(
    h("thead", {}, h("tr", {}, h("th", {}, "Scenario"), h("th", {}, "Truth"), h("th", {}, "Expected"), ...modes.map(m => h("th", {}, modeShort(m))))),
    h("tbody", {}, ...scen.map(s => h("tr", {},
      h("td", {}, s.label),
      h("td", {}, s.truth),
      h("td", {}, decisionTag(s.expected)),
      ...modes.map(m => {
        const set = lab.filter(t => t.scenario === s.id && t.mode === m);
        if (!set.length) return h("td", { class: "muted" }, "—");
        const ok = set.filter(t => t.correct).length;
        const p = ok / set.length;
        return h("td", {}, h("div", { class: "sc-cell" },
          h("strong", {}, pct(p, 0)),
          h("div", { class: "meter", "aria-hidden": "true" }, h("i", { style: `width:${p * 100}%` })),
          h("small", {}, `${ok}/${set.length}`)));
      })))));
}

function renderLatency(sel) {
  const lat = latencyStats(sel);
  const hostOnly = sel.length && sel.every(t => t.lat_src === "host");
  $("#lat-sub").textContent = ui.mode ? `${modeLabel(ui.mode)}${hostOnly ? " · approximate, timed on PC from serial output" : " · measured on ESP32"}` : "";
  charts.latency.update({
    values: lat.values, unit: "ms", color: "var(--s1)",
    ref: { x: H1.latencyMs, label: "H1 limit 100 ms" },
    ariaLabel: "Histogram of decision latency"
  });
  const s = (l, v) => h("div", {}, h("dt", {}, l), h("dd", {}, v));
  const ms = v => (v === null ? "—" : `${v.toFixed(2)} ms`);
  $("#lat-stats").replaceChildren(s("Median", ms(lat.median)), s("Mean", ms(lat.mean)), s("p95", ms(lat.p95)), s("Max", ms(lat.max)));
}

function renderThreshold(sel) {
  const byThr = groupBy(sel.filter(t => t.thr_cm !== null), t => t.thr_cm);
  const thr = [...byThr.keys()].sort((a, b) => a - b);
  const pts = key => thr.map(x => [x, confusion(byThr.get(x))[key].p]).map(([x, p]) => [x, p === null ? null : p * 100]);
  charts.thr.update({
    series: thr.length >= 2 ? [
      { name: "TAR", color: "var(--s1)", points: pts("tar") },
      { name: "TRR", color: "var(--s2)", points: pts("trr") }
    ] : [{ name: "TAR", color: "var(--s1)", points: [] }],
    xDomain: thr.length >= 2 ? [thr[0], thr[thr.length - 1]] : [0, 1],
    xTicks: thr.length >= 2 ? thr : undefined,
    markers: true,
    yMax: 100,
    yLabel: "%",
    refs: [{ y: 90, label: "TARGET 90%" }],
    xFormat: (v, long) => (long ? `threshold ${v} cm` : `${v}`),
    yFormat: (v, long) => (long ? `${v.toFixed(1)}%` : `${v}`),
    emptyText: thr.length === 1 ? `All trials used one threshold (${thr[0]} cm). Repeat at others to compare.` : "No data yet",
    ariaLabel: "TAR and TRR as the proximity threshold changes"
  });
}

// ---------- export / import ----------
const COLS = ["session", "at", "source", "scenario", "truth", "expected", "decision", "correct", "excluded", "mode", "thr_cm", "tol_cm",
  "fmt", "id", "seq", "claim_cm", "d_cm", "v_cms", "ttc_s", "a_g", "motion",
  "check_format", "check_auth", "check_fresh", "check_proximity", "check_consistency", "check_motion", "reason", "lat_ms", "lat_src", "rtt_ms", "trial", "src"];

function toRow(t) {
  const s = store.sessions.find(x => x.id === t.session);
  return COLS.map(c => {
    let v;
    if (c === "session") v = s ? s.name : t.session;
    else if (c.startsWith("check_")) v = t.checks?.[c.slice(6)];
    else v = t[c];
    if (v === null || v === undefined) return "";
    return /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  }).join(",");
}

function exportCsv() {
  const rows = filtered();
  if (!rows.length) { toast("Nothing to export in this selection.", "error"); return; }
  download(`fcw-trials-${stamp()}.csv`, [COLS.join(","), ...rows.map(toRow)].join("\r\n"), "text/csv");
}

function exportJson() {
  const rows = filtered();
  const ids = new Set(rows.map(t => t.session));
  download(`fcw-session-${stamp()}.json`, JSON.stringify({
    format: "fcw-dashboard-v2", exportedAt: new Date().toISOString(),
    sessions: store.sessions.filter(s => ids.has(s.id)), trials: rows
  }, null, 1), "application/json");
}

function summaryRows() {
  const lab = labelled(filtered());
  return MODE_ORDER.filter(m => lab.some(t => t.mode === m)).map(m => {
    const set = lab.filter(t => t.mode === m);
    const c = confusion(set);
    const lat = latencyStats(set);
    return {
      mode: modeLabel(m), n: c.n,
      tar: `${pct(c.tar.p)} [${pct(c.tar.lo)}–${pct(c.tar.hi)}]`,
      trr: `${pct(c.trr.p)} [${pct(c.trr.lo)}–${pct(c.trr.hi)}]`,
      far: pct(c.far.p),
      p95: lat.p95 === null ? "—" : `${lat.p95.toFixed(1)} ms`
    };
  });
}

async function copyTable(kind) {
  const rows = summaryRows();
  if (!rows.length) { toast("No labelled trials to summarise.", "error"); return; }
  const head = ["Filter mode", "n", "TAR [95% CI]", "TRR [95% CI]", "FAR", "p95 latency"];
  const body = rows.map(r => [r.mode, r.n, r.tar, r.trr, r.far, r.p95]);
  let text;
  if (kind === "md") {
    text = [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...body.map(r => `| ${r.join(" | ")} |`)].join("\n");
  } else {
    const esc = s => String(s).replace(/%/g, "\\%").replace(/–/g, "--");
    text = [
      "\\begin{table}[h]", "\\centering", "\\begin{tabular}{lrllll}", "\\hline",
      `${head.map(esc).join(" & ")} \\\\`, "\\hline",
      ...body.map(r => `${r.map(esc).join(" & ")} \\\\`), "\\hline", "\\end{tabular}",
      "\\caption{Filter performance per mode (TAR = genuine warnings accepted, TRR = false warnings rejected).}",
      "\\end{table}"
    ].join("\n");
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(`Results table copied as ${kind === "md" ? "Markdown" : "LaTeX"}.`, "success");
  } catch {
    download(`fcw-results.${kind === "md" ? "md" : "tex"}`, text, "text/plain");
  }
}

async function importFile(e) {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    let trials = [];
    if (file.name.toLowerCase().endsWith(".json")) {
      const data = JSON.parse(text);
      trials = Array.isArray(data) ? data : data.trials || [];
    } else {
      trials = parseCsv(text);
    }
    trials = trials.filter(t => t && (t.decision === "ACCEPT" || t.decision === "REJECT"));
    if (!trials.length) throw new Error("No trials found in the file.");
    const s = importTrials(trials, `Imported · ${file.name}`);
    ui.session = s.id;
    renderSessionSelect();
    render();
    toast(`Imported ${trials.length} trials into “${s.name}”.`, "success");
  } catch (err) {
    toast(`Import failed: ${err.message}`, "error");
  }
}

function parseCsv(text) {
  const lines = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); lines.push(row); row = []; cur = "";
    } else cur += ch;
  }
  if (cur || row.length) { row.push(cur); lines.push(row); }
  const [head, ...rest] = lines.filter(r => r.some(Boolean));
  const numeric = new Set(["thr_cm", "tol_cm", "seq", "claim_cm", "d_cm", "v_cms", "ttc_s", "a_g", "lat_ms", "rtt_ms", "trial"]);
  return rest.map(r => {
    const t = { checks: {} };
    head.forEach((k, i) => {
      const v = r[i] ?? "";
      if (k.startsWith("check_")) t.checks[k.slice(6)] = v || "skip";
      else if (numeric.has(k)) t[k] = v === "" ? null : Number(v);
      else if (k === "correct" || k === "excluded") t[k] = v === "true" ? true : v === "false" ? false : null;
      else if (k !== "session") t[k] = v === "" ? null : v;
    });
    t.excluded = Boolean(t.excluded);
    return t;
  });
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
