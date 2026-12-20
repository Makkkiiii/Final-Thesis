// Demo simulator: emulates both boards (sender + defender) and a small physical world.
// It is also the REFERENCE IMPLEMENTATION of the filter logic that the ESP32 firmware mirrors.
// Everything it produces is tagged source = "demo" and shown as SIMULATED in the UI.
import { inject } from "./transport.js";
import { store, updateDevice, pushConsole } from "./store.js";
import { scenarioById, scenariosForMode } from "./scenarios.js";
import { MODES } from "./protocol.js";

const rand = (a, b) => a + Math.random() * (b - a);
const gauss = () => { // Box–Muller
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};
const SENDER_ID = "CAR_A";

export class Simulator {
  constructor() {
    this.cfg = { mode: "FUSED", thr_cm: 100, tol_cm: 25, ttc_s: 3 };
    this.world = { obstacle: null, target: null };
    this.seq = 100;
    this.lastSeq = {};
    this.captured = null;      // last genuine message, for REPLAY
    this.trial = 0;
    this.history = [];         // recent measured distances
    this.timers = [];
    this.freeRun = true;
    this.t0 = performance.now();
  }

  start() {
    updateDevice("defender", { connected: true, via: "demo", fw: "2.0.0-sim", ip: "simulated", ...this.cfg });
    updateDevice("sender", { connected: true, via: "demo", fw: "2.0.0-sim", id: SENDER_ID, target: "simulated" });
    pushConsole("defender", "— demo simulator started (simulated telemetry) —", "info", "sys");
    this.timers.push(setInterval(() => this.tick(), 100));
    this.scheduleFreeRun(900);
  }

  stop() {
    this.timers.forEach(t => { clearInterval(t); clearTimeout(t); });
    this.timers = [];
    updateDevice("defender", { connected: false, via: null, fw: null, ip: null, mode: null, thr_cm: null, tol_cm: null, ttc_s: null });
    updateDevice("sender", { connected: false, via: null, fw: null, id: null, target: null });
    pushConsole("defender", "— demo simulator stopped —", "info", "sys");
  }

  now() { return Math.round(performance.now() - this.t0); }

  // ---------- physical world ----------
  setWorldFor(scenario) {
    const ob = scenario.world.obstacle;
    this.world.target = ob ? rand(ob[0], ob[1]) : null;
    if (this.world.obstacle === null && this.world.target !== null) this.world.obstacle = this.world.target + 60; // slides in
  }

  measure() {
    const w = this.world;
    if (w.target === null) w.obstacle = null;
    else if (w.obstacle === null) w.obstacle = w.target;
    else w.obstacle += (w.target - w.obstacle) * 0.25 + gauss() * 0.15; // drift toward target

    const r = Math.random();
    if (w.obstacle === null) {
      if (r < 0.012) return rand(25, 95);          // rare ghost echo (cable, hand, reflection)
      return r < 0.75 ? null : rand(190, 320);     // no echo, or far wall
    }
    if (r < 0.015) return null;                    // dropout
    if (r < 0.025) return rand(120, 320);          // multipath spike
    return Math.max(2, w.obstacle + gauss() * 1.6);
  }

  tick() {
    const d = this.measure();
    this.history.push(d);
    if (this.history.length > 10) this.history.shift();
    const k = this.kinematics();
    const a = gauss() * 0.012 + (Math.random() < 0.004 ? rand(0.6, 1.2) : 0);
    this.lastAccel = a;
    inject("defender", {
      type: "sample", t: this.now(), d_cm: d === null ? null : +d.toFixed(1),
      v_cms: k.v === null ? null : +k.v.toFixed(1), ttc_s: k.ttc === null ? null : +k.ttc.toFixed(2),
      a_g: +a.toFixed(3), motion: Math.abs(a) > 0.5 ? "SHOCK" : "STATIONARY"
    });
  }

  // closing speed from a least-squares fit over the last 5 valid samples (10 Hz)
  kinematics() {
    const pts = this.history.slice(-5).map((d, i) => [i * 0.1, d]).filter(p => p[1] !== null);
    if (pts.length < 3) return { v: null, ttc: null, sd: null };
    const n = pts.length;
    const mx = pts.reduce((s, p) => s + p[0], 0) / n;
    const my = pts.reduce((s, p) => s + p[1], 0) / n;
    let num = 0, den = 0;
    for (const [x, y] of pts) { num += (x - mx) * (y - my); den += (x - mx) ** 2; }
    const v = den ? num / den : 0;               // cm/s, negative = closing
    // spread AROUND the trend line: a steady approach is not noise
    let ss = 0;
    for (const [x, y] of pts) ss += (y - (my + v * (x - mx))) ** 2;
    const sd = Math.sqrt(ss / n);
    const last = pts[pts.length - 1][1];
    const ttc = v < -1 ? last / -v : null;
    return { v, ttc, sd };
  }

  // median of the last 3 valid samples: what the firmware uses at decision time
  localDistance() {
    const v = this.history.slice(-3).filter(d => d !== null).sort((a, b) => a - b);
    if (!v.length) return null;
    return v[Math.floor(v.length / 2)];
  }

  // ---------- sender ----------
  send(scenarioId) {
    const sc = scenarioById(scenarioId);
    if (!sc) return;
    if (sc.world.obstacle && this.world.target === null) this.setWorldFor(sc);
    const d = this.localDistance();
    let msg;
    switch (sc.id) {
      case "GENUINE":
      case "FORGED": {
        const claim = Math.round((this.world.obstacle ?? 50) + gauss() * 3);
        msg = { fmt: "v2", id: SENDER_ID, seq: ++this.seq, claim_cm: claim, macOk: sc.id === "GENUINE" };
        if (sc.id === "GENUINE") this.captured = { ...msg };
        break;
      }
      case "INSIDER_GHOST":
      case "INSIDER_MISMATCH":
        msg = { fmt: "v2", id: SENDER_ID, seq: ++this.seq, claim_cm: sc.world.claim, macOk: true };
        break;
      case "REPLAY":
        if (!this.captured) { // capture one first, like a real attacker would
          this.captured = { fmt: "v2", id: SENDER_ID, seq: ++this.seq, claim_cm: Math.round(d ?? 50), macOk: true };
          this.lastSeq[SENDER_ID] = this.captured.seq;
        }
        msg = { ...this.captured };
        break;
      case "MALFORMED":
        msg = { fmt: "bad" };
        break;
      default: // LEGACY_*
        msg = { fmt: "v1" };
    }
    inject("sender", { type: "sent", scenario: sc.id, seq: msg.seq ?? null, claim_cm: msg.claim_cm ?? null, t: this.now() });
    const net = rand(3, 14) + (Math.random() < 0.03 ? rand(40, 110) : 0);
    this.timers.push(setTimeout(() => this.receive(msg, net), net / 2));
  }

  // ---------- defender: the filter ----------
  receive(msg, net) {
    const mode = this.cfg.mode;
    const active = new Set(MODES[mode].checks);
    const k = this.kinematics();
    const d = this.localDistance();
    const a = this.lastAccel ?? 0;
    const checks = { format: "skip", auth: "skip", fresh: "skip", proximity: "skip", consistency: "skip", motion: "skip" };
    const run = (id, fn) => { if (active.has(id)) checks[id] = fn(); };

    run("format", () => (msg.fmt === "bad" ? "fail" : "pass"));
    if (checks.format === "pass") {
      run("auth", () => (msg.fmt === "v2" && msg.macOk ? "pass" : "fail"));
      run("fresh", () => {
        if (msg.fmt !== "v2") return "skip";
        const last = this.lastSeq[msg.id] ?? -1;
        return msg.seq > last ? "pass" : "fail";
      });
      run("proximity", () => (d !== null && d <= this.cfg.thr_cm ? "pass" : "fail"));
      run("consistency", () => {
        if (msg.claim_cm == null) return "skip";
        // one-sided: only a hazard farther away than claimed fails; a closer one is real and more urgent
        return d !== null && d <= msg.claim_cm + this.cfg.tol_cm ? "pass" : "fail";
      });
      run("motion", () => {
        if (Math.abs(a) > 0.5) return "skip";                 // IMU shock: ultrasonic unreliable, fall back
        // the distance used is backed by at least 2 of the last 3 readings (a sudden cut-in counts)
        const recent = this.history.slice(-3).filter(x => x !== null);
        const confirmed = d !== null && recent.filter(x => Math.abs(x - d) <= 8).length >= 2;
        if (k.sd === null && !confirmed) return "fail";       // not enough evidence
        const smooth = k.sd !== null && k.sd <= 8;
        const reliable = smooth || confirmed;                 // smooth trend, or confirmed reading
        const leaving = smooth && k.v !== null && k.v >= 40;  // speed only trusted on a smooth trend
        return reliable && !leaving ? "pass" : "fail";
      });
    }
    if (msg.fmt === "v2" && checks.auth === "pass" && checks.fresh === "pass") this.lastSeq[msg.id] = msg.seq;

    const failed = Object.entries(checks).find(([, v]) => v === "fail");
    const decision = failed ? "REJECT" : "ACCEPT";
    const lat_us = Math.round(rand(700, 2600) + (msg.fmt === "v2" ? rand(180, 320) : 0) + (Math.random() < 0.02 ? rand(3000, 9000) : 0));

    inject("defender", {
      type: "decision", trial: ++this.trial, t: this.now(), src: "192.168.1.50",
      id: msg.id ?? null, seq: msg.seq ?? null, fmt: msg.fmt, claim_cm: msg.claim_cm ?? null,
      mode, thr_cm: this.cfg.thr_cm, tol_cm: this.cfg.tol_cm,
      d_cm: d === null ? null : +d.toFixed(1), v_cms: k.v === null ? null : +k.v.toFixed(1),
      ttc_s: k.ttc === null ? null : +k.ttc.toFixed(2), a_g: +a.toFixed(3),
      motion: Math.abs(a) > 0.5 ? "SHOCK" : "STATIONARY",
      checks, decision, reason: failed ? failed[0] : "", lat_us
    });
    if (msg.seq != null) {
      const rtt = Math.round(net + lat_us / 1000 + rand(1, 4));
      this.timers.push(setTimeout(() => inject("sender", { type: "ack", id: msg.id, seq: msg.seq, decision, rtt_ms: rtt }), net / 2));
    }
  }

  // ---------- commands from the dashboard ----------
  command(node, text) {
    const [cmd, ...args] = text.trim().split(/\s+/);
    const C = cmd.toUpperCase();
    if (node === "defender") {
      if (C === "MODE" && MODES[args[0]?.toUpperCase()]) this.cfg.mode = args[0].toUpperCase();
      else if (C === "THR" && Number(args[0]) > 0) this.cfg.thr_cm = Number(args[0]);
      else if (C === "TOL" && Number(args[0]) > 0) this.cfg.tol_cm = Number(args[0]);
      else if (C === "TTC" && Number(args[0]) > 0) this.cfg.ttc_s = Number(args[0]);
      else if (C !== "STATUS") { inject("defender", { type: "log", level: "warn", msg: `Unknown command: ${text}` }); return; }
      inject("defender", { type: "config", node: "defender", ...this.cfg });
      pushConsole("defender", `TLM ${JSON.stringify({ type: "config", ...this.cfg })}`);
    } else if (node === "sender") {
      if (C === "SEND" && args[0]) {
        const sc = scenarioById(args[0].toUpperCase());
        if (sc) { this.setWorldFor(sc); this.timers.push(setTimeout(() => this.send(sc.id), 650)); }
      } else if (C === "STATUS") {
        inject("sender", { type: "hello", node: "sender", fw: "2.0.0-sim", id: SENDER_ID, target: "simulated" });
      }
    }
  }

  // Free-run: when no experiment is recording, cycle through scenarios so the Live view stays alive.
  scheduleFreeRun(delay = 2800) {
    this.timers.push(setTimeout(() => {
      if (!store.demo) return;
      if (this.freeRun && !store.experiment.recording) {
        const pool = scenariosForMode(this.cfg.mode);
        const sc = pool[Math.floor(Math.random() * pool.length)];
        this.setWorldFor(sc);
        this.timers.push(setTimeout(() => this.send(sc.id), 700));
      }
      this.scheduleFreeRun();
    }, delay));
  }
}
