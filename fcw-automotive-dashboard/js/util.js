import { MODES } from "./protocol.js";
import { scenarioById } from "./scenarios.js";
import { emit } from "./store.js";

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// h("div", {class:"x", onclick: fn}, "text", child, ...) — text is always set via textContent
export function h(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else if (k === "dataset") Object.assign(n.dataset, v);
    else if (v === true) n.setAttribute(k, "");
    else n.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

export function icon(name, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

export const clock = d => new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const f1 = v => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : Number(v).toFixed(1));
export const f0 = v => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : Math.round(Number(v)).toString());
export const latText = ms => (ms === null || ms === undefined ? "—" : ms < 10 ? `${ms.toFixed(2)} ms` : `${ms.toFixed(1)} ms`);
export const modeLabel = m => MODES[m]?.label || m || "—";
export const modeShort = m => MODES[m]?.short || m || "—";
export const scenarioLabel = id => scenarioById(id)?.label || "Unlabelled";

export function decisionTag(decision) {
  const acc = decision === "ACCEPT";
  return h("span", { class: `tag ${acc ? "accept" : "reject"}` }, icon(acc ? "warn" : "shield"), acc ? "Accept" : "Reject");
}

export function reasonText(t) {
  const d = t.d_cm, thr = t.thr_cm ?? 100;
  if (t.decision === "ACCEPT") {
    if (t.mode === "NONE") return "Shown without verification (baseline: no filter).";
    if (t.mode === "AUTH") return "Signature and sequence valid. No physical check in this mode.";
    return `Hazard confirmed: object measured at ${f1(d)} cm${t.claim_cm != null ? ` (claimed ${f0(t.claim_cm)} cm)` : ""}.`;
  }
  switch (t.reason) {
    case "format": return "Malformed message: not a valid forward collision warning.";
    case "auth": return t.fmt === "v1" ? "Unsigned legacy message: the sender cannot be verified." : "Invalid signature: the sender is not trusted.";
    case "fresh": return `Replay detected: sequence #${t.seq ?? "?"} was already used.`;
    case "proximity": return d === null ? "No echo: nothing detected ahead, so no physical evidence of a hazard." : `Nothing within ${f0(thr)} cm: nearest object is ${f1(d)} cm away.`;
    case "consistency": return d === null ? "Claimed hazard not seen: no object measured." : `Exaggerated claim: hazard claimed at ${f0(t.claim_cm)} cm, but the nearest object is ${f1(d)} cm away.`;
    case "motion":
      if (t.v_cms !== null && t.v_cms >= 40) return `Object moving away (${f1(t.v_cms)} cm/s) or erratic readings: no reliable collision course.`;
      if (t.v_cms === null) return "Too few sensor readings: the local evidence is not reliable.";
      return "Erratic sensor readings: the local evidence is not reliable.";
    default: return "Warning rejected.";
  }
}

export function checkDetail(t, id, state, inMode) {
  if (!inMode) return "not used in this mode";
  if (state === "skip") {
    if (id === "motion" && t.motion === "SHOCK") return "IMU shock: fell back to proximity";
    if (t.checks?.format === "fail") return "not reached";
    return "not applicable";
  }
  switch (id) {
    case "format": return t.fmt === "v2" ? "signed v2 message" : t.fmt === "v1" ? "legacy FCW_WARN" : "unrecognised payload";
    case "auth": return state === "pass" ? "HMAC-SHA256 valid" : t.fmt === "v1" ? "no signature" : "HMAC mismatch";
    case "fresh": return state === "pass" ? `seq #${t.seq} is new` : `seq #${t.seq} already seen`;
    case "proximity": return t.d_cm === null ? "no echo" : `${f1(t.d_cm)} cm ${state === "pass" ? "≤" : ">"} ${f0(t.thr_cm ?? 100)} cm`;
    case "consistency": return t.d_cm === null ? "no measurement" : `${f1(t.d_cm)} cm ${state === "pass" ? "≤" : ">"} claim ${f0(t.claim_cm)} + ${f0(t.tol_cm ?? 25)} cm`;
    case "motion": return `${(t.motion || "—").toLowerCase()} · ${t.v_cms === null ? "—" : `${f1(t.v_cms)} cm/s`}`;
    default: return "";
  }
}

export function toast(text, kind = "info") { emit("toast", { text, kind }); }

export function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function throttleFrame(fn, minMs = 200) {
  let last = 0, queued = false;
  return () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function run() {
      const now = performance.now();
      if (now - last < minMs) { requestAnimationFrame(run); return; }
      last = now;
      queued = false;
      fn();
    });
  };
}
