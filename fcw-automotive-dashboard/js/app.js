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
// the dark pill behind the selected tab slides from tab to tab
const nav = $(".nav");
const pill = h("span", { class: "nav-pill", "aria-hidden": "true" });
nav.prepend(pill);
function placePill() {
  const t = tabs.find(b => b.getAttribute("aria-selected") === "true");
  if (!t) return;
  pill.style.width = `${t.offsetWidth}px`;
  pill.style.transform = `translateX(${t.offsetLeft}px)`;
}
placePill();
nav.classList.add("has-pill");
new ResizeObserver(placePill).observe(nav);   // tab widths change once the font loads
requestAnimationFrame(() => requestAnimationFrame(() => nav.classList.add("pill-ready")));   // no slide on first paint

function showView(name, focus = false) {
  for (const t of tabs) {
    const active = t.dataset.view === name;
    t.setAttribute("aria-selected", String(active));
    t.tabIndex = active ? 0 : -1;
    $(`#view-${t.dataset.view}`).hidden = !active;
    if (active && focus) t.focus();
  }
  placePill();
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

// the dashboard has one (light) theme; forget the dark choice older versions may have saved
try { localStorage.removeItem("fcw-theme-v3"); } catch {}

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
