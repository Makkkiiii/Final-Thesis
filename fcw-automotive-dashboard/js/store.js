// Central state + tiny event bus + localStorage persistence.
import { scenarioById } from "./scenarios.js";

const KEY = "fcw-dashboard-v2";
const MAX_SAMPLES = 900;   // ~90 s at 10 Hz
const MAX_CONSOLE = 600;
const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event).delete(fn);
}
export function emit(event, payload) {
  listeners.get(event)?.forEach(fn => {
    try { fn(payload); } catch (err) { console.error(`[${event}]`, err); }
  });
}

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export const store = {
  trials: [],
  sessions: [],
  sessionId: null,
  experiment: { recording: false, scenario: "GENUINE", target: 20 },
  device: {
    defender: { connected: false, via: null, fw: null, ip: null, mode: null, thr_cm: null, tol_cm: null, ttc_s: null, lastSeen: null },
    sender:   { connected: false, via: null, fw: null, id: null, target: null, lastSeen: null }
  },
  live: { samples: [], lastDecision: null, lastSample: null },
  console: [],
  pendingSent: [],   // "sent" messages awaiting their decision (for auto-labelling)
  demo: false,
  stats: { malformed: 0 }
};

// ---------- persistence ----------
export function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "null");
    if (saved) {
      store.trials = Array.isArray(saved.trials) ? saved.trials : [];
      store.sessions = Array.isArray(saved.sessions) ? saved.sessions : [];
      store.sessionId = saved.sessionId || null;
      Object.assign(store.experiment, saved.experiment || {}, { recording: false });
    }
  } catch (err) {
    console.warn("Could not load saved data", err);
  }
  if (!store.sessions.length) newSession("Session 1");
  if (!store.sessions.some(s => s.id === store.sessionId)) store.sessionId = store.sessions[0].id;
}

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        trials: store.trials, sessions: store.sessions, sessionId: store.sessionId,
        experiment: { scenario: store.experiment.scenario, target: store.experiment.target }
      }));
    } catch (err) {
      emit("toast", { kind: "error", text: "Browser storage is full. Export your data and clear old sessions." });
    }
  }, 250);
}

// ---------- sessions ----------
export function newSession(name) {
  const s = { id: uid(), name: name || `Session ${store.sessions.length + 1}`, createdAt: new Date().toISOString(), notes: "" };
  store.sessions.push(s);
  store.sessionId = s.id;
  save();
  emit("sessions");
  return s;
}
export function currentSession() {
  return store.sessions.find(s => s.id === store.sessionId) || null;
}
export function renameSession(id, name) {
  const s = store.sessions.find(x => x.id === id);
  if (s && name.trim()) { s.name = name.trim(); save(); emit("sessions"); }
}
export function deleteSession(id) {
  store.trials = store.trials.filter(t => t.session !== id);
  store.sessions = store.sessions.filter(s => s.id !== id);
  if (!store.sessions.length) newSession("Session 1");
  if (!store.sessions.some(s => s.id === store.sessionId)) store.sessionId = store.sessions[0].id;
  save();
  emit("sessions");
  emit("trials");
}

// ---------- incoming telemetry ----------
let consoleSeq = 0;
export function pushConsole(node, text, level = "info", dir = "in") {
  store.console.push({ n: ++consoleSeq, at: new Date(), node, text, level, dir });
  if (store.console.length > MAX_CONSOLE) store.console.splice(0, store.console.length - MAX_CONSOLE);
  emit("console");
}

export function pushSample(sample) {
  store.live.samples.push(sample);
  if (store.live.samples.length > MAX_SAMPLES) store.live.samples.splice(0, store.live.samples.length - MAX_SAMPLES);
  store.live.lastSample = sample;
  emit("sample", sample);
}

export function updateDevice(node, patch) {
  Object.assign(store.device[node], patch, { lastSeen: Date.now() });
  emit("device", node);
}

export function noteSent(msg) {
  store.pendingSent.push({ ...msg, at: performance.now() });
  // keep only recent ones
  const cutoff = performance.now() - 5000;
  store.pendingSent = store.pendingSent.filter(p => p.at >= cutoff);
}

export function noteAck(msg) {
  if (msg.seq === null || msg.seq === undefined) return;
  const t = [...store.trials].reverse().find(x => x.seq === msg.seq && x.id === (msg.id ?? x.id));
  if (t && t.rtt_ms == null && Number.isFinite(Number(msg.rtt_ms))) {
    t.rtt_ms = Number(msg.rtt_ms);
    save();
    emit("trials");
  }
}

// Match a decision to the "sent" message that caused it (by seq, else the most recent unmatched one).
function matchSent(d) {
  let i = -1;
  if (d.seq !== null) i = store.pendingSent.findIndex(p => p.seq === d.seq);
  if (i < 0) {
    const cutoff = performance.now() - 2000;
    for (let k = store.pendingSent.length - 1; k >= 0; k--) {
      if (store.pendingSent[k].at >= cutoff) { i = k; break; }
    }
  }
  if (i < 0) return null;
  return store.pendingSent.splice(i, 1)[0];
}

export function pushDecision(d, source) {
  const sent = matchSent(d);
  const rec = store.experiment.recording;
  const scenarioId = rec ? (sent?.scenario && scenarioById(sent.scenario) ? sent.scenario : store.experiment.scenario) : null;
  const sc = scenarioById(scenarioId);
  const trial = {
    uid: uid(),
    session: store.sessionId,
    at: new Date().toISOString(),
    source,
    scenario: sc ? sc.id : null,
    truth: sc ? sc.truth : null,
    expected: sc ? sc.expected : null,
    correct: sc ? d.decision === sc.expected : null,
    excluded: false,
    rtt_ms: null,
    sent_scenario: sent?.scenario || null, // what the sender said it sent (informational; labels come from recording)
    ...stripType(d)
  };
  delete trial.raw;
  store.trials.push(trial);
  store.live.lastDecision = trial;
  save();
  emit("decision", trial);
  emit("trials");
  return trial;
}

function stripType({ type, ...rest }) { return rest; }

export function setTrialExcluded(uidValue, excluded) {
  const t = store.trials.find(x => x.uid === uidValue);
  if (t) { t.excluded = excluded; save(); emit("trials"); }
}
export function deleteTrial(uidValue) {
  store.trials = store.trials.filter(x => x.uid !== uidValue);
  save();
  emit("trials");
}
// Deletes every trial of one session (the session itself stays).
export function clearSessionTrials(sessionId) {
  store.trials = store.trials.filter(x => x.session !== sessionId);
  save();
  emit("trials");
}
export function relabelTrial(uidValue, scenarioId) {
  const t = store.trials.find(x => x.uid === uidValue);
  const sc = scenarioById(scenarioId);
  if (!t) return;
  t.scenario = sc ? sc.id : null;
  t.truth = sc ? sc.truth : null;
  t.expected = sc ? sc.expected : null;
  t.correct = sc ? t.decision === sc.expected : null;
  save();
  emit("trials");
}
export function importTrials(trials, sessionName) {
  const s = newSession(sessionName);
  for (const t of trials) store.trials.push({ ...t, uid: uid(), session: s.id });
  save();
  emit("trials");
  return s;
}
