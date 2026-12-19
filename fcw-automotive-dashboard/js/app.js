import { store, on, emit, load } from "./store.js";
import { setSimulator, disconnect } from "./transport.js";
import { Simulator } from "./demo.js";
import { $, $$, h } from "./util.js";
import { initLive } from "./views/live.js";
import { initExperiment } from "./views/experiment.js";
import { initResults } from "./views/results.js";
import { initDevice } from "./views/device.js";

load();

// ---------- tabs ----------
const tabs = $$('[role="tab"]');
function showView(name, focus = false) {
  for (const t of tabs) {
    const active = t.dataset.view === name;
    t.setAttribute("aria-selected", String(active));
    t.tabIndex = active ? 0 : -1;
    $(`#view-${t.dataset.view}`).hidden = !active;
    if (active && focus) t.focus();
  }
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  emit("view", name);
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => showView(t.dataset.view));
  t.addEventListener("keydown", e => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (d) { e.preventDefault(); showView(tabs[(i + d + tabs.length) % tabs.length].dataset.view, true); }
  });
});
$$("[data-goto]").forEach(b => b.addEventListener("click", () => showView(b.dataset.goto)));

// ---------- theme ----------
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("fcw-theme-v3", theme); } catch {}
  const btn = $("#theme-btn");
  btn.textContent = theme === "dark" ? "Light" : "Dark";
  btn.setAttribute("aria-label", theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#131313" : "#ffffff");
  emit("theme", theme);
}
$("#theme-btn").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
setTheme(document.documentElement.dataset.theme || "light");

// ---------- demo ----------
let sim = null;
async function setDemo(enabled) {
  const toggle = $("#demo-toggle");
  toggle.checked = enabled;
  if (enabled && !sim) {
    await disconnect("defender");
    await disconnect("sender");
    store.demo = true;
    sim = new Simulator();
    setSimulator(sim);
    sim.start();
  } else if (!enabled && sim) {
    store.demo = false;
    sim.stop();
    sim = null;
    setSimulator(null);
  }
  $("#sim-banner").hidden = !enabled;
  emit("demo", enabled);
}
$("#demo-toggle").addEventListener("change", e => setDemo(e.target.checked));
on("demo:off", () => setDemo(false));

// ---------- connection pills ----------
function renderPills() {
  for (const node of ["defender", "sender"]) {
    const d = store.device[node];
    const pill = $(`#pill-${node}`);
    const state = d.via === "demo" ? "demo" : d.via === "connecting" ? "connecting" : d.connected ? "on" : "";
    pill.className = `link-status ${state}`;
    $("b", pill).textContent = d.via === "demo" ? "Simulated" : d.via === "connecting" ? "Connecting" : d.connected ? (d.via === "wifi" ? "Wi-Fi" : "USB") : "Offline";
  }
}
on("device", renderPills);

// ---------- toasts ----------
on("toast", ({ text, kind = "info" }) => {
  const t = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, text);
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), kind === "error" ? 7000 : 3800);
});

// ---------- boot ----------
initLive();
initExperiment();
initResults();
initDevice();
renderPills();
const initial = location.hash.slice(1);
showView(["live", "experiment", "results", "device"].includes(initial) ? initial : "live");
if (new URLSearchParams(location.search).has("demo")) setDemo(true); // e.g. dashboard.html?demo for presentations

if (location.protocol === "file:") {
  emit("toast", { kind: "error", text: "Opened as a file. Run start-dashboard.bat (or any local web server) so the modules and serial access work." });
}
