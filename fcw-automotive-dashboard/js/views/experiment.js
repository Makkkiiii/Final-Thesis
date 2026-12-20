import { store, on, emit, save, newSession, renameSession, currentSession, setTrialExcluded, deleteTrial, relabelTrial, clearSessionTrials } from "../store.js";
import { SCENARIOS, scenarioById, scenariosForMode } from "../scenarios.js";
import { MODE_ORDER } from "../protocol.js";
import { sendCommand, isLinked } from "../transport.js";
import { $, h, clock, f1, f0, latText, modeShort, decisionTag, toast } from "../util.js";

let autoRun = null; // {left, timer}

export function initExperiment() {
  $("#session-new").addEventListener("click", () => {
    const name = prompt("Name for the new session:", `Session ${store.sessions.length + 1}`);
    if (name !== null) newSession(name.trim() || undefined);
  });
  $("#session-rename").addEventListener("click", () => {
    const s = currentSession();
    const name = s && prompt("Rename session:", s.name);
    if (name) renameSession(s.id, name);
  });
  $("#session-select").addEventListener("change", e => {
    store.sessionId = e.target.value;
    save();
    emit("sessions");
    emit("trials");
  });
  $("#target-input").value = store.experiment.target;
  $("#target-input").addEventListener("change", e => {
    store.experiment.target = Math.max(1, Math.min(500, Number(e.target.value) || 20));
    e.target.value = store.experiment.target;
    save();
    renderProgress();
    renderScenarios();
  });
  $("#trials-clear").addEventListener("click", () => {
    const n = sessionTrials().length;
    const name = currentSession()?.name || "this session";
    if (n && confirm(`Delete all ${n} trial${n === 1 ? "" : "s"} in "${name}"? This cannot be undone.`)) {
      clearSessionTrials(store.sessionId);
      toast(`Cleared ${n} trial${n === 1 ? "" : "s"}.`, "success");
    }
  });
  $("#record-btn").addEventListener("click", () => setRecording(!store.experiment.recording));
  $("#send-once").addEventListener("click", () => sendOnce());
  $("#auto-run").addEventListener("click", () => (autoRun ? stopAuto() : startAuto()));

  on("sessions", renderSessions);
  on("trials", () => { renderProgress(); renderTrials(); renderScenarios(); });
  on("device", () => { renderScenarios(); renderRun(); });
  on("experiment", () => { renderRecord(); renderScenarios(); renderRun(); });

  renderSessions();
  renderRecord();
  renderScenarios();
  renderRun();
  renderProgress();
  renderTrials();
}

function setRecording(on) {
  store.experiment.recording = on;
  if (!on) stopAuto();
  emit("experiment");
}

function currentMode() {
  return store.device.defender.mode || null;
}

function availableScenarios() {
  const mode = currentMode();
  return mode ? scenariosForMode(mode) : SCENARIOS;
}

function senderIsV2() {
  const fw = String(store.device.sender.fw || "");
  return isLinked("sender") && fw !== "" && !fw.includes("legacy");
}

function sessionTrials() {
  return store.trials.filter(t => t.session === store.sessionId);
}

// ---------- rendering ----------
function renderSessions() {
  const sel = $("#session-select");
  sel.replaceChildren(...store.sessions.map(s => h("option", { value: s.id, selected: s.id === store.sessionId }, s.name)));
}

function renderRecord() {
  const btn = $("#record-btn");
  const rec = store.experiment.recording;
  btn.setAttribute("aria-pressed", String(rec));
  $("span", btn).textContent = rec ? "Recording: stop" : "Start recording";
}

function renderScenarios() {
  const grid = $("#scenario-grid");
  const list = availableScenarios();
  const mode = currentMode();
  if (!list.some(s => s.id === store.experiment.scenario)) store.experiment.scenario = list[0].id;
  $("#scen-mode-note").textContent = mode === "LEGACY"
    ? "Legacy firmware: only v1 scenarios apply"
    : mode ? `Defender mode: ${modeShort(mode)}` : "Defender offline: showing all scenarios";
  const counts = new Map();
  for (const t of sessionTrials()) {
    if (!t.scenario || t.excluded || (mode && t.mode !== mode)) continue;
    counts.set(t.scenario, (counts.get(t.scenario) || 0) + 1);
  }
  const target = store.experiment.target;
  grid.replaceChildren(...list.map(s => {
    const n = counts.get(s.id) || 0;
    const selected = s.id === store.experiment.scenario;
    return h("button", {
      class: "scenario", role: "radio", "aria-checked": String(selected), type: "button",
      onclick: () => {
        store.experiment.scenario = s.id;
        save();
        emit("experiment");
        // keep the sender's D2 button on the same scenario (v2 sender over USB)
        if (senderIsV2() && !store.demo) sendCommand("sender", `SELECT ${s.id}`, { silent: true });
      }
    },
      h("strong", {}, s.label),
      h("span", { class: "sc-attack" }, s.attack),
      h("div", { class: "sc-foot" },
        h("span", { class: `tag ${s.expected === "ACCEPT" ? "accept" : "reject"}` }, `Expect ${s.expected.toLowerCase()}`),
        h("span", { class: "sc-count" }, `${n}/${target}`)),
      h("div", { class: "meter", "aria-hidden": "true" }, h("i", { style: `width:${Math.min(100, (n / target) * 100)}%` })));
  }));
}

function renderRun() {
  const s = scenarioById(store.experiment.scenario);
  if (!s) return;
  $("#run-detail").replaceChildren(h("div", { class: "run-detail" },
    h("h3", {}, s.label),
    h("dl", {},
      h("div", {}, h("dt", {}, "Physical setup"), h("dd", {}, h("div", { class: "setup-box" }, s.setup))),
      h("div", {}, h("dt", {}, "Sender transmits"), h("dd", {}, s.sends)),
      h("div", {}, h("dt", {}, "Threat"), h("dd", {}, s.attack)),
      h("div", {}, h("dt", {}, "Correct outcome"), h("dd", {}, decisionTag(s.expected), `  (${s.truth} warning)`))
    )));

  const sender = store.device.sender;
  const canSend = isLinked("sender") && (store.demo || !String(sender.fw || "").includes("legacy"));
  $("#send-once").disabled = !canSend;
  $("#auto-run").disabled = !canSend;
  $("#auto-run").textContent = autoRun ? `Stop auto-run (${autoRun.left} left)` : "Start auto-run";
  const followNote = senderIsV2() && !store.demo ? " D6 on the ESP8266 picks the scenario here too." : "";
  const legacySender = String(sender.fw || "").includes("legacy");
  $("#run-hint").textContent = canSend
    ? (store.experiment.recording
      ? `Recording. Every warning the defender decides is labelled with its scenario.${followNote}`
      : `Sending turns recording on automatically.${followNote}`)
    : legacySender
      ? `Sender not controllable from here. Turn recording on, set up the scene, then press the send button (D2) on the ESP8266${s.id === "MALFORMED" ? " in INVALID mode" : ""}. Each decision is labelled “${s.short}”.`
      : "Connect the sender over USB (Setup) so this page follows its D6 button. Without it, pick the same scenario here and with D6 on the ESP8266, turn recording on, then press D2.";
}

function renderProgress() {
  const table = $("#progress-table");
  const trials = sessionTrials().filter(t => t.scenario && !t.excluded);
  const modes = MODE_ORDER.filter(m => trials.some(t => t.mode === m) || m === currentMode());
  const scen = SCENARIOS.filter(s => trials.some(t => t.scenario === s.id) || availableScenarios().includes(s));
  $("#prog-total").textContent = `${trials.length} labelled trial${trials.length === 1 ? "" : "s"}`;
  if (!modes.length) {
    table.replaceChildren(h("tbody", {}, h("tr", {}, h("td", { class: "empty" }, "Connect the defender (or turn on Demo) and record some trials."))));
    return;
  }
  const target = store.experiment.target;
  table.replaceChildren(
    h("thead", {}, h("tr", {}, h("th", {}, "Scenario"), h("th", {}, "Expected"), ...modes.map(m => h("th", {}, modeShort(m))))),
    h("tbody", {}, ...scen.map(s => h("tr", {},
      h("td", {}, s.label),
      h("td", {}, decisionTag(s.expected)),
      ...modes.map(m => {
        const set = trials.filter(t => t.scenario === s.id && t.mode === m);
        if (!set.length) return h("td", { class: "muted" }, `0/${target}`);
        const ok = set.filter(t => t.correct).length;
        return h("td", {},
          h("div", { class: "sc-cell" },
            h("strong", {}, `${set.length}/${target}`),
            h("div", { class: "meter", "aria-hidden": "true" }, h("i", { style: `width:${Math.min(100, (set.length / target) * 100)}%` })),
            h("small", {}, `${Math.round((ok / set.length) * 100)}% correct`)));
      }))))
  );
}

function renderTrials() {
  const table = $("#trials-table");
  const trials = sessionTrials().slice(-300).reverse();
  $("#trials-count").textContent = `${sessionTrials().length} received · showing latest ${trials.length}`;
  $("#trials-clear").style.display = trials.length ? "" : "none"; // nothing to clear: hide it
  const head = h("thead", {}, h("tr", {},
    ...["#", "Time", "Scenario", "Mode", "Decision", "Correct", "Distance", "Claim", "Latency", "RTT", "Source", ""].map(x => h("th", {}, x))));
  if (!trials.length) {
    table.replaceChildren(head, h("tbody", {}, h("tr", {}, h("td", { class: "empty", colspan: 12 }, "No trials in this session yet."))));
    return;
  }
  table.replaceChildren(head, h("tbody", {}, ...trials.map(t => {
    const sel = h("select", { "aria-label": "Scenario label", onchange: e => relabelTrial(t.uid, e.target.value) },
      h("option", { value: "", selected: !t.scenario }, "Unlabelled"),
      ...SCENARIOS.map(s => h("option", { value: s.id, selected: s.id === t.scenario }, s.label)));
    return h("tr", { class: t.excluded ? "excluded" : "" },
      h("td", { class: "mono" }, t.trial ?? "—"),
      h("td", {}, clock(t.at)),
      h("td", {}, sel),
      h("td", {}, modeShort(t.mode)),
      h("td", {}, decisionTag(t.decision)),
      h("td", {}, t.correct === null ? h("span", { class: "muted" }, "—") : h("span", { class: `tag ${t.correct ? "ok" : "bad"}` }, t.correct ? "Yes" : "No")),
      h("td", { class: "num" }, t.d_cm === null ? "no echo" : `${f1(t.d_cm)} cm`),
      h("td", { class: "num" }, t.claim_cm === null ? "—" : `${f0(t.claim_cm)} cm`),
      h("td", { class: "num" }, latText(t.lat_ms)),
      h("td", { class: "num" }, t.rtt_ms == null ? "—" : `${f0(t.rtt_ms)} ms`),
      h("td", {}, t.source === "demo" ? h("span", { class: "tag sim" }, "SIM") : t.source),
      h("td", {},
        h("button", { class: "btn ghost small", type: "button", onclick: () => setTrialExcluded(t.uid, !t.excluded), title: "Exclude from results (keeps the record)" }, t.excluded ? "Include" : "Exclude"),
        " ",
        h("button", { class: "btn ghost small", type: "button", onclick: () => { if (confirm("Delete this trial permanently?")) deleteTrial(t.uid); }, "aria-label": "Delete trial" }, "✕")));
  })));
}

// ---------- sending ----------
async function sendOnce() {
  if (!store.experiment.recording) setRecording(true);
  const ok = await sendCommand("sender", `SEND ${store.experiment.scenario}`);
  if (!ok) toast("Could not reach the sender.", "error");
}

function startAuto() {
  const n = Math.max(1, Math.min(200, Number($("#auto-n").value) || 10));
  if (!store.experiment.recording) setRecording(true);
  autoRun = { left: n, timer: null };
  const step = async () => {
    if (!autoRun) return;
    if (!store.experiment.recording) { stopAuto(); return; }
    await sendCommand("sender", `SEND ${store.experiment.scenario}`, { silent: autoRun.left % 5 !== 0 });
    autoRun.left--;
    renderRun();
    if (autoRun.left <= 0) { stopAuto(); toast(`Auto-run finished: ${n} warnings sent.`, "success"); return; }
    autoRun.timer = setTimeout(step, 1600);
  };
  step();
  renderRun();
}

function stopAuto() {
  if (autoRun?.timer) clearTimeout(autoRun.timer);
  autoRun = null;
  renderRun();
}
