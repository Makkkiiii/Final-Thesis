// Evaluation maths: confusion matrix, rates with Wilson 95 % intervals, latency percentiles.
// Positive class = genuine warning. Accept = predicted positive.

export const H1 = { tar: 0.9, trr: 0.9, latencyMs: 100 };

export function wilson(k, n, z = 1.96) {
  if (!n) return { p: null, lo: null, hi: null, k, n };
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half), k, n };
}

export function percentile(values, q) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

export const labelled = trials => trials.filter(t => t.scenario && t.truth && !t.excluded);

export function confusion(trials) {
  const c = { TP: 0, FN: 0, FP: 0, TN: 0 };
  for (const t of labelled(trials)) {
    const acc = t.decision === "ACCEPT";
    if (t.truth === "genuine") acc ? c.TP++ : c.FN++;
    else acc ? c.FP++ : c.TN++;
  }
  const n = c.TP + c.FN + c.FP + c.TN;
  return {
    ...c, n,
    tar: wilson(c.TP, c.TP + c.FN),   // genuine accepted
    trr: wilson(c.TN, c.TN + c.FP),   // false rejected
    far: wilson(c.FP, c.TN + c.FP),   // false accepted
    frr: wilson(c.FN, c.TP + c.FN),   // genuine rejected
    acc: wilson(c.TP + c.TN, n)
  };
}

export function latencyStats(trials, field = "lat_ms") {
  const v = trials.filter(t => !t.excluded).map(t => t[field]).filter(Number.isFinite);
  return {
    n: v.length,
    median: percentile(v, 0.5),
    p95: percentile(v, 0.95),
    max: v.length ? Math.max(...v) : null,
    mean: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null,
    values: v
  };
}

export function groupBy(items, keyFn) {
  const map = new Map();
  for (const it of items) {
    const k = keyFn(it);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  return map;
}

// H1 verdict for one set of trials
export function h1Verdict(trials) {
  const c = confusion(trials);
  const lat = latencyStats(labelled(trials));
  const tarOk = c.tar.p !== null ? c.tar.p >= H1.tar : null;
  const trrOk = c.trr.p !== null ? c.trr.p >= H1.trr : null;
  const latOk = lat.p95 !== null ? lat.p95 < H1.latencyMs : null;
  const all = [tarOk, trrOk, latOk];
  return {
    c, lat, tarOk, trrOk, latOk,
    overall: all.includes(null) ? null : all.every(Boolean)
  };
}

export const pct = (p, d = 1) => (p === null || p === undefined ? "—" : `${(p * 100).toFixed(d)}%`);
export const fmt = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : Number(v).toFixed(d));
