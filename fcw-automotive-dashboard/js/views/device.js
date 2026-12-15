import { store, on, emit, save, deleteSession, currentSession } from "../store.js";
import { MODES, SELECTABLE_MODES } from "../protocol.js";
import { connectSerial, connectWebSocket, disconnect, sendCommand, serialSupported } from "../transport.js";
import { $, h, clock, modeLabel, toast } from "../util.js";

const MODE_TEXT = {
  NONE: "Baseline. Every well-formed warning is shown to the driver. This is the H1 comparison point.",
  AUTH: "Standard V2V security only: HMAC signature + replay protection. No physical check, so insiders get through.",
  US: "Signature + freshness + ultrasonic proximity. Rejects warnings with nothing physically ahead.",
  FUSED: "The proposed filter. Adds claim-vs-measurement consistency and IMU/stability checks.",
  LEGACY: "Original firmware (simulated). Ultrasonic proximity only, no signature."
};

let pendingMode = null;
let rendered = 0;

export function initDevice() {
  $("#def-serial").addEventListener("click", () => connectSerial("defender"));
  $("#snd-serial").addEventListener("click", () => connectSerial("sender"));
  $("#def-ws").addEventListener("click", () => connectWebSocket($("#def-ip").value));
  $("#def-ip").value = localStorage.getItem("fcw-ip") || "";
  $("#def-ip").addEventListener("change", e => localStorage.setItem("fcw-ip", e.target.value.trim()));
  $("#def-ip").addEventListener("keydown", e => { if (e.key === "Enter") connectWebSocket(e.target.value); });
  $("#def-disconnect").addEventListener("click", () => (store.demo ? emit("demo:off") : disconnect("defender")));
  $("#snd-disconnect").addEventListener("click", () => (store.demo ? emit("demo:off") : disconnect("sender")));
  if (!serialSupported()) {
    $("#def-serial").disabled = true;
    $("#snd-serial").disabled = true;
    $("#def-serial").title = $("#snd-serial").title = "Web Serial needs Chrome or Edge on desktop";
  }

  const thr = $("#cfg-thr"), tol = $("#cfg-tol");
  thr.addEventListener("input", () => { $("#thr-val").textContent = `${thr.value} cm`; });
  tol.addEventListener("input", () => { $("#tol-val").textContent = `${tol.value} cm`; });
  $("#cfg-apply").addEventListener("click", applyConfig);

  $("#con-filter").addEventListener("change", () => { rendered = 0; renderConsole(true); });
  $("#con-clear").addEventListener("click", () => { store.console.length = 0; rendered = 0; renderConsole(true); });
  $("#cmd-form").addEventListener("submit", e => {
    e.preventDefault();
    const input = $("#cmd-input");
    const text = input.value.trim();
    if (!text) return;
    sendCommand($("#cmd-node").value, text);
    input.value = "";
  });

  $("#delete-session").addEventListener("click", () => {
    const s = currentSession();
    if (s && confirm(`Delete session “${s.name}” and all its trials? Export it first if you need it.`)) deleteSession(s.id);
  });
  $("#delete-demo").addEventListener("click", () => {
    const n = store.trials.filter(t => t.source === "demo").length;
    if (!n) { toast("There are no simulated trials."); return; }
    if (confirm(`Delete ${n} simulated trials from every session?`)) {
      store.trials = store.trials.filter(t => t.source !== "demo");
      save();
      emit("trials");
    }
  });

  on("device", renderDevices);
  on("console", () => renderConsole(false));
  on("trials", renderStorage);
  on("sessions", renderStorage);
  renderDevices();
  renderConsole(true);
  renderStorage();
}

function kv(label, value) {
  return h("div", {}, h("dt", {}, label), h("dd", { title: value ?? "" }, value ?? "—"));
}

function statusText(d) {
  if (d.via === "demo") return ["Simulated", "demo"];
  if (d.via === "connecting") return ["Connecting…", ""];
  if (d.connected) return [d.via === "wifi" ? "Connected · Wi-Fi" : "Connected · USB", "on"];
  return ["Offline", ""];
}

function renderDevices() {
  const def = store.device.defender, snd = store.device.sender;
  const [dt, dc] = statusText(def), [st, sc] = statusText(snd);
  $("#def-status").textContent = dt; $("#def-status").className = `status ${dc}`;
  $("#snd-status").textContent = st; $("#snd-status").className = `status ${sc}`;
  $("#def-info").replaceChildren(
    kv("Firmware", def.fw), kv("IP address", def.ip), kv("Mode", def.mode ? modeLabel(def.mode) : null),
    kv("Threshold", def.thr_cm != null ? `${def.thr_cm} cm` : null), kv("Tolerance", def.tol_cm != null ? `${def.tol_cm} cm` : null),
    kv("Last message", def.lastSeen ? clock(def.lastSeen) : null), kv("Malformed lines", String(store.stats.malformed)));
  $("#snd-info").replaceChildren(
    kv("Firmware", snd.fw), kv("Sender ID", snd.id), kv("Target", snd.target), kv("Last message", snd.lastSeen ? clock(snd.lastSeen) : null));

  const legacy = String(def.fw || "").includes("legacy");
  const modes = store.demo ? [...SELECTABLE_MODES, "LEGACY"] : SELECTABLE_MODES;
  const current = pendingMode || def.mode || "FUSED";
  $("#cfg-mode").replaceChildren(...modes.map(m => h("button", {
    type: "button", role: "radio", "aria-checked": String(m === current), disabled: legacy || undefined,
    onclick: () => { pendingMode = m; renderDevices(); }
  }, MODES[m].short)));
  $("#mode-explainer").replaceChildren(...modes.map(m => h("div", { class: m === current ? "active" : "" }, h("strong", {}, modeLabel(m)), MODE_TEXT[m])));

  const thr = $("#cfg-thr"), tol = $("#cfg-tol");
  if (document.activeElement !== thr && def.thr_cm != null && !pendingMode) { thr.value = def.thr_cm; $("#thr-val").textContent = `${def.thr_cm} cm`; }
  if (document.activeElement !== tol && def.tol_cm != null && !pendingMode) { tol.value = def.tol_cm; $("#tol-val").textContent = `${def.tol_cm} cm`; }
  const online = def.connected || store.demo;
  $("#cfg-apply").disabled = !online || legacy;
  $("#cfg-note").textContent = legacy
    ? "The original firmware has a fixed 100 cm threshold and ignores commands. Upgrade it to v2 to change settings."
    : online ? "" : "Connect the defender to change its settings.";
}

async function applyConfig() {
  const def = store.device.defender;
  const mode = pendingMode || def.mode || "FUSED";
  const thr = Number($("#cfg-thr").value), tol = Number($("#cfg-tol").value);
  let ok = true;
  if (mode !== def.mode) ok = (await sendCommand("defender", `MODE ${mode}`)) && ok;
  if (thr !== def.thr_cm) ok = (await sendCommand("defender", `THR ${thr}`)) && ok;
  if (tol !== def.tol_cm) ok = (await sendCommand("defender", `TOL ${tol}`)) && ok;
  pendingMode = null;
  if (ok) toast("Settings sent to the defender.", "success");
  renderDevices();
}

function renderConsole(full) {
  const pre = $("#console");
  const filter = $("#con-filter").value;
  if (full) { pre.replaceChildren(); rendered = 0; }
  const frag = document.createDocumentFragment();
  for (const l of store.console) {
    if (l.n <= rendered) continue;
    if (filter !== "all" && l.node !== filter) continue;
    frag.appendChild(h("span", { class: `ln ${l.node} ${l.dir === "out" ? "out" : l.dir === "sys" ? "sys" : ""} ${l.level === "warn" ? "warn" : ""}` },
      h("time", {}, clock(l.at)), h("b", {}, l.dir === "out" ? `→ ${l.node}` : l.node), l.text));
  }
  rendered = store.console.length ? store.console[store.console.length - 1].n : rendered;
  pre.appendChild(frag);
  while (pre.childNodes.length > 600) pre.removeChild(pre.firstChild);
  if ($("#con-autoscroll").checked) pre.scrollTop = pre.scrollHeight;
}

function renderStorage() {
  const bytes = new Blob([localStorage.getItem("fcw-dashboard-v2") || ""]).size;
  const demo = store.trials.filter(t => t.source === "demo").length;
  $("#storage-info").textContent = `${store.trials.length} trials (${demo} simulated) in ${store.sessions.length} session${store.sessions.length === 1 ? "" : "s"} · ${(bytes / 1024).toFixed(0)} KB in this browser's local storage. Export important sessions; clearing browser data deletes them.`;
}
