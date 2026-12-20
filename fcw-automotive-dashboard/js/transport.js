// Connections: Web Serial (defender and/or sender) and WebSocket (defender over Wi-Fi).
// Every line from every link goes through the protocol parser and into the store.
import { createLineParser, fromObject } from "./protocol.js";
import {
  store, emit, save, pushConsole, pushSample, pushDecision, updateDevice, noteSent, noteAck
} from "./store.js";
import { scenarioById } from "./scenarios.js";

let simulator = null;
export const setSimulator = sim => { simulator = sim; };

const links = { defender: null, sender: null };
export const serialSupported = () => "serial" in navigator;

// The Trials page follows the scenario chosen on the sender (its D6 button).
function followSenderScenario(id) {
  if (!scenarioById(id) || store.experiment.scenario === id) return;
  store.experiment.scenario = id;
  save();
  emit("experiment");
}

// ---------- message routing ----------
export function handleMessage(node, msg, source) {
  switch (msg.type) {
    case "log":
      if (msg.malformed) { store.stats.malformed++; emit("device", node); }
      break;
    case "hello":
    case "config": {
      const target = msg.node === "sender" || msg.node === "defender" ? msg.node : node;
      const patch = {};
      for (const k of ["fw", "ip", "mode", "thr_cm", "tol_cm", "ttc_s", "id", "target"]) if (msg[k] !== undefined) patch[k] = msg[k];
      updateDevice(target, patch);
      if (target === "sender" && msg.scenario) followSenderScenario(String(msg.scenario).toUpperCase());
      break;
    }
    case "select":
      followSenderScenario(msg.scenario);
      break;
    case "sample":
      pushSample(msg);
      break;
    case "decision": {
      const d = store.device.defender;
      if (d.mode !== msg.mode || (msg.thr_cm !== null && d.thr_cm !== msg.thr_cm)) {
        updateDevice("defender", { mode: msg.mode, ...(msg.thr_cm !== null ? { thr_cm: msg.thr_cm } : {}) });
      }
      pushDecision(msg, source);
      break;
    }
    case "sent":
      noteSent(msg);
      break;
    case "ack":
      noteAck(msg);
      break;
  }
}

function handleLine(node, parser, line, source) {
  const msgs = parser(line);
  const isSample = msgs.length === 1 && msgs[0].type === "sample";
  if (!isSample) {
    const malformed = msgs.some(m => m.malformed);
    pushConsole(node, line, malformed ? "warn" : "info");
  }
  msgs.forEach(m => handleMessage(node, m, source));
}

// ---------- Web Serial ----------
class SerialLink {
  constructor(node) {
    this.node = node;
    this.port = null;
    this.reader = null;
    this.keep = false;
    this.parser = createLineParser();
  }
  async connect() {
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: 115200 });
    if (!this.port.readable) throw new Error("The selected device has no readable stream.");
    this.keep = true;
    this.loop();
  }
  async loop() {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (this.keep && this.port?.readable) {
        this.reader = this.port.readable.getReader();
        try {
          while (true) {
            const { value, done } = await this.reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";
            if (buffer.length > 4096) buffer = ""; // runaway line without newline
            lines.forEach(l => handleLine(this.node, this.parser, l, "serial"));
          }
        } finally {
          try { this.reader.releaseLock(); } catch {}
          this.reader = null;
        }
      }
    } catch (err) {
      if (this.keep) emit("toast", { kind: "error", text: `${cap(this.node)} serial error: ${err.message || "device stopped responding"}` });
    }
    if (this.keep && links[this.node] === this) await disconnect(this.node); // device unplugged
  }
  async write(text) {
    if (!this.port?.writable) throw new Error("Port is not writable");
    const writer = this.port.writable.getWriter();
    try { await writer.write(new TextEncoder().encode(text + "\n")); }
    finally { writer.releaseLock(); }
  }
  async close() {
    this.keep = false;
    try { await this.reader?.cancel(); } catch {}
    try { await this.port?.close(); } catch {}
    this.port = null;
  }
}

// ---------- WebSocket ----------
class WsLink {
  constructor(node, host) {
    this.node = node;
    this.host = host;
    this.ws = null;
    this.parser = createLineParser();
    this.closedByUser = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const url = /^wss?:\/\//.test(this.host) ? this.host : `ws://${this.host}:81/`;
      let opened = false;
      this.ws = new WebSocket(url);
      const timer = setTimeout(() => { if (!opened) { this.ws.close(); reject(new Error("Timed out. Check the IP and that both devices are on the same Wi-Fi.")); } }, 6000);
      this.ws.onopen = () => { opened = true; clearTimeout(timer); resolve(); };
      this.ws.onerror = () => { if (!opened) { clearTimeout(timer); reject(new Error("Could not reach the ESP32 WebSocket server.")); } };
      this.ws.onmessage = ev => String(ev.data).split(/\r?\n/).forEach(l => handleLine(this.node, this.parser, l, "ws"));
      this.ws.onclose = () => {
        if (opened && !this.closedByUser) {
          emit("toast", { kind: "error", text: "WebSocket connection to the defender was lost." });
          disconnect(this.node);
        }
      };
    });
  }
  async write(text) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open");
    this.ws.send(text);
  }
  async close() {
    this.closedByUser = true;
    try { this.ws?.close(); } catch {}
  }
}

// ---------- public API ----------
export async function connectSerial(node) {
  if (!serialSupported()) {
    emit("toast", { kind: "error", text: "Web Serial needs Chrome or Edge on a desktop computer." });
    return;
  }
  if (store.demo) emit("demo:off");
  await disconnect(node);
  const link = new SerialLink(node);
  try {
    await link.connect();
    links[node] = link;
    updateDevice(node, { connected: true, via: "serial" });
    pushConsole(node, "— serial connected —", "info", "sys");
    // Ask v2 firmware to introduce itself (legacy firmware just ignores it).
    // The sender's answer also tells the Trials page which scenario D2 will send.
    setTimeout(() => sendCommand(node, "STATUS", { silent: true }), 400);
  } catch (err) {
    if (err.name !== "NotFoundError") emit("toast", { kind: "error", text: `Could not open serial port: ${err.message}` });
  }
}

export async function connectWebSocket(host) {
  if (!host) { emit("toast", { kind: "error", text: "Enter the ESP32's IP address first." }); return; }
  if (store.demo) emit("demo:off");
  await disconnect("defender");
  const link = new WsLink("defender", host.trim());
  updateDevice("defender", { connected: false, via: "connecting" });
  try {
    await link.connect();
    links.defender = link;
    updateDevice("defender", { connected: true, via: "wifi", ip: host.trim() });
    pushConsole("defender", `— WebSocket connected to ${host} —`, "info", "sys");
    sendCommand("defender", "STATUS", { silent: true });
  } catch (err) {
    updateDevice("defender", { connected: false, via: null });
    emit("toast", { kind: "error", text: err.message });
  }
}

export async function disconnect(node) {
  const link = links[node];
  links[node] = null;
  if (link) {
    await link.close();
    pushConsole(node, "— disconnected —", "info", "sys");
  }
  if (store.device[node].via !== "demo") updateDevice(node, { connected: false, via: null });
}

export function isLinked(node) {
  return Boolean(links[node]) || (store.demo && simulator);
}

export async function sendCommand(node, text, { silent = false } = {}) {
  if (store.demo && simulator) {
    if (!silent) pushConsole(node, text, "info", "out");
    simulator.command(node, text);
    return true;
  }
  const link = links[node];
  if (!link) {
    if (!silent) emit("toast", { kind: "error", text: `The ${node} is not connected.` });
    return false;
  }
  try {
    await link.write(text);
    if (!silent) pushConsole(node, text, "info", "out");
    return true;
  } catch (err) {
    emit("toast", { kind: "error", text: `Could not send to ${node}: ${err.message}` });
    return false;
  }
}

// Inject a raw object as if a device sent it (used by the simulator)
export function inject(node, obj) {
  handleMessage(node, fromObject(obj), "demo");
}

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

if (serialSupported()) {
  navigator.serial.addEventListener("disconnect", ev => {
    for (const node of ["defender", "sender"]) {
      if (links[node] instanceof SerialLink && links[node].port === ev.target) disconnect(node);
    }
  });
}
