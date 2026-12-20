// Parses device output into typed messages. Understands three formats:
//  1. v2 telemetry:  "TLM {json}" lines (serial) or bare JSON (WebSocket)
//  2. the original defender firmware's human-readable text ("RESULT: ACCEPTED ...")
//  3. the old dashboard's key=value lines ("trial=1,distance_cm=..,decision=..")

export const MODES = {
  NONE:   { label: "No filter",       short: "Baseline", checks: ["format"] },
  AUTH:   { label: "Signature only",  short: "Auth",     checks: ["format", "auth", "fresh"] },
  US:     { label: "Ultrasonic",      short: "Ultrasonic", checks: ["format", "auth", "fresh", "proximity"] },
  FUSED:  { label: "Ultrasonic + IMU", short: "Fused",   checks: ["format", "auth", "fresh", "proximity", "consistency", "motion"] },
  LEGACY: { label: "Legacy firmware", short: "Legacy",   checks: ["format", "proximity"] }
};
export const MODE_ORDER = ["NONE", "AUTH", "US", "FUSED", "LEGACY"];
export const SELECTABLE_MODES = ["NONE", "AUTH", "US", "FUSED"];

export const CHECKS = [
  { id: "format",      label: "Format",      hint: "Message is a well-formed FCW warning" },
  { id: "auth",        label: "Signature",   hint: "HMAC-SHA256 matches the shared key" },
  { id: "fresh",       label: "Freshness",   hint: "Sequence number is new for this sender (no replay)" },
  { id: "proximity",   label: "Proximity",   hint: "Ultrasonic sees an object within the threshold" },
  { id: "consistency", label: "Claim match", hint: "The hazard is not farther away than claimed (plus the tolerance)" },
  { id: "motion",      label: "Motion",      hint: "Readings are stable and the IMU shows no shock" }
];

const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const upper = v => String(v ?? "").trim().toUpperCase();
const noEcho = d => (d !== null && d < 0 ? null : d); // firmware reports -1 for "no echo"
const CHECK_STATES = new Set(["pass", "fail", "skip"]);

export function normalizeDecision(o) {
  const checks = {};
  for (const c of CHECKS) {
    const v = String(o.checks?.[c.id] ?? "skip").toLowerCase();
    checks[c.id] = CHECK_STATES.has(v) ? v : "skip";
  }
  const decision = upper(o.decision);
  if (decision !== "ACCEPT" && decision !== "REJECT") return null;
  const mode = upper(o.mode) in MODES ? upper(o.mode) : "LEGACY";
  const latMs = o.lat_us !== undefined ? num(o.lat_us) / 1000 : num(o.lat_ms ?? o.latency_ms ?? o.latency);
  return {
    trial: num(o.trial),
    t: num(o.t),
    src: o.src ? String(o.src) : null,
    id: o.id ? String(o.id) : null,
    seq: num(o.seq),
    fmt: ["v1", "v2", "bad"].includes(o.fmt) ? o.fmt : "v1",
    claim_cm: num(o.claim_cm),
    mode,
    thr_cm: num(o.thr_cm),
    tol_cm: num(o.tol_cm),
    d_cm: noEcho(num(o.d_cm ?? o.distance_cm ?? o.distance)),
    v_cms: num(o.v_cms),
    ttc_s: num(o.ttc_s),
    a_g: num(o.a_g ?? o.imu),
    motion: o.motion ? upper(o.motion) : null,
    checks,
    decision,
    reason: o.reason ? String(o.reason) : (decision === "REJECT" ? firstFail(checks) : ""),
    lat_ms: latMs,
    lat_src: o.lat_src || (latMs === null ? null : "device")
  };
}

function firstFail(checks) {
  return CHECKS.find(c => checks[c.id] === "fail")?.id || "";
}

export function normalizeSample(o) {
  return {
    t: num(o.t),
    d_cm: num(o.d_cm),
    v_cms: num(o.v_cms),
    ttc_s: num(o.ttc_s),
    a_g: num(o.a_g),
    motion: o.motion ? upper(o.motion) : null,
    at: Date.now()
  };
}

// Returns a stateful line parser for one connection. Each call returns an array of messages:
//   {type:"decision"|"sample"|"hello"|"config"|"sent"|"ack"|"log", ...}
export function createLineParser() {
  let pending = null; // legacy text firmware: the warning currently being processed
  let legacyTrial = 0;

  return function parse(rawLine) {
    const line = String(rawLine).replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed) return [];

    // 1. v2 telemetry
    let jsonText = null;
    if (trimmed.startsWith("TLM ")) jsonText = trimmed.slice(4);
    else if (trimmed.startsWith("{") && trimmed.endsWith("}")) jsonText = trimmed;
    if (jsonText) {
      try {
        return [fromObject(JSON.parse(jsonText), line)];
      } catch {
        return [{ type: "log", level: "warn", msg: line, malformed: true }];
      }
    }

    // 2. old dashboard key=value format
    if (/^trial=/i.test(trimmed) && /decision=/i.test(trimmed)) {
      const fields = {};
      trimmed.split(",").forEach(part => {
        const i = part.indexOf("=");
        if (i > 0) fields[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
      });
      const d = normalizeDecision({
        ...fields, mode: "LEGACY", fmt: "v1",
        checks: { format: "pass", proximity: upper(fields.decision) === "ACCEPT" ? "pass" : "fail" }
      });
      return d ? [{ type: "decision", ...d, raw: line }] : [{ type: "log", level: "warn", msg: line, malformed: true }];
    }

    // 3. original defender firmware text output
    const out = [{ type: "log", level: "info", msg: line }];
    let m;
    if ((m = trimmed.match(/^Received from ([\d.]+):\s*(.*)$/))) {
      pending = { src: m[1], msg: m[2].trim(), startedAt: performance.now(), d_cm: null, a_g: null };
    } else if (pending && (m = trimmed.match(/^Distance:\s*([\d.]+)\s*cm/i))) {
      pending.d_cm = Number(m[1]);
    } else if (pending && /^Distance:\s*No echo/i.test(trimmed)) {
      pending.d_cm = null;
    } else if (pending && (m = trimmed.match(/^ACC raw:\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)/))) {
      pending.a_g = Number(m[1]) / 16384; // MPU-6050 default ±2 g range
    } else if (pending && (m = trimmed.match(/^RESULT:\s*(ACCEPTED|REJECTED)/i))) {
      const accepted = m[1].toUpperCase() === "ACCEPTED";
      out.push(legacyDecision(pending, accepted ? "ACCEPT" : "REJECT", ++legacyTrial, line));
      pending = null;
    } else if (pending && /^Ignored: unrecognized message/i.test(trimmed)) {
      out.push(legacyDecision(pending, "REJECT", ++legacyTrial, line, true));
      pending = null;
    } else if ((m = trimmed.match(/^ESP32 IP:\s*([\d.]+)/))) {
      out.push({ type: "hello", node: "defender", fw: "1.x (legacy)", ip: m[1], mode: "LEGACY", thr_cm: 100 });
    } else if (/^Defender ready/i.test(trimmed)) {
      out.push({ type: "hello", node: "defender", fw: "1.x (legacy)", mode: "LEGACY", thr_cm: 100 });
    } else if (/^Attacker ready/i.test(trimmed)) {
      out.push({ type: "hello", node: "sender", fw: "1.x (legacy)" });
    } else if ((m = trimmed.match(/^Sent:\s*(\S+)/))) {
      const payload = m[1];
      out.push({ type: "sent", scenario: null, payload, seq: null, legacy: true });
    }
    return out;
  };

  function legacyDecision(p, decision, trial, raw, malformed = false) {
    const latMs = performance.now() - p.startedAt;
    return {
      type: "decision",
      trial, t: null, src: p.src, id: null, seq: null,
      fmt: malformed ? "bad" : "v1",
      claim_cm: null, mode: "LEGACY", thr_cm: 100, tol_cm: null,
      d_cm: p.d_cm, v_cms: null, ttc_s: null, a_g: p.a_g, motion: null,
      checks: {
        format: malformed ? "fail" : "pass", auth: "skip", fresh: "skip",
        proximity: malformed ? "skip" : (decision === "ACCEPT" ? "pass" : "fail"),
        consistency: "skip", motion: "skip"
      },
      decision,
      reason: malformed ? "format" : (decision === "REJECT" ? "proximity" : ""),
      lat_ms: latMs,
      lat_src: "host", // measured on the PC over serial: an upper bound, not device latency
      raw
    };
  }
}

export function fromObject(o, raw = "") {
  // v1 WebSocket firmware: {"trial":1,"message":"FCW_WARN","decision":"ACCEPT","distance":42.5,"imu":0.01,"latency":18}
  if (!o.type && o.decision !== undefined) {
    const acc = upper(o.decision) === "ACCEPT";
    const bad = o.message !== undefined && upper(o.message) !== "FCW_WARN";
    const d = normalizeDecision({
      ...o, mode: "LEGACY", fmt: bad ? "bad" : "v1",
      checks: { format: bad ? "fail" : "pass", proximity: bad ? "skip" : acc ? "pass" : "fail" }
    });
    return d ? { type: "decision", ...d, raw } : { type: "log", level: "warn", msg: raw || JSON.stringify(o), malformed: true };
  }
  const type = String(o.type || "").toLowerCase();
  if (type === "decision") {
    const d = normalizeDecision(o);
    return d ? { type, ...d, raw } : { type: "log", level: "warn", msg: raw || JSON.stringify(o), malformed: true };
  }
  if (type === "sample") return { type, ...normalizeSample(o) };
  if (type === "hello" || type === "config") return { ...o, type, mode: o.mode ? upper(o.mode) : undefined };
  if (type === "sent" || type === "ack") return { ...o, type, scenario: o.scenario ? upper(o.scenario) : null, seq: num(o.seq) };
  if (type === "select") return { type, scenario: o.scenario ? upper(o.scenario) : null }; // sender's D6 button
  if (type === "log") return { type, level: o.level || "info", msg: String(o.msg ?? "") };
  return { type: "log", level: "warn", msg: raw || JSON.stringify(o), malformed: true };
}
