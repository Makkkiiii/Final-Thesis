// Small dependency-free SVG chart kit (works offline).
// Line (with crosshair), grouped columns (with CI whiskers + target line), histogram.
// Colours come from CSS custom properties so light/dark themes swap automatically.

const NS = "http://www.w3.org/2000/svg";
function el(tag, attrs = {}, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}
function txt(parent, x, y, text, attrs = {}) {
  const t = el("text", { x, y, ...attrs }, parent);
  t.textContent = text;
  return t;
}

export function niceTicks(min, max, count = 4) {
  if (min === max) max = min + 1;
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => span / s <= count) || mag * 10;
  const start = Math.ceil(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + step * 1e-9; v += step) ticks.push(+v.toFixed(10));
  return { ticks, step };
}
// ticks for a value axis that must cover [0, max]
function coverTicks(max, count = 4) {
  const { ticks, step } = niceTicks(0, max, count);
  while (ticks[ticks.length - 1] < max - 1e-9) ticks.push(+(ticks[ticks.length - 1] + step).toFixed(10));
  return { ticks, step };
}

// Shared chart frame: svg + tooltip + resize handling.
class Frame {
  constructor(host, height) {
    this.host = host;
    this.height = height;
    host.classList.add("chart");
    host.innerHTML = "";
    this.svg = el("svg", { role: "img" }, host);
    this.tip = document.createElement("div");
    this.tip.className = "chart-tip";
    this.tip.hidden = true;
    host.appendChild(this.tip);
    this.ro = new ResizeObserver(() => this.draw && this.draw());
    this.ro.observe(host);
  }
  size() {
    const w = Math.max(240, this.host.clientWidth);
    this.svg.setAttribute("viewBox", `0 0 ${w} ${this.height}`);
    this.svg.setAttribute("width", w);
    this.svg.setAttribute("height", this.height);
    this.svg.replaceChildren();
    return w;
  }
  showTip(x, y, rows, title) {
    this.tip.replaceChildren();
    if (title) {
      const h = document.createElement("div");
      h.className = "tip-title";
      h.textContent = title;
      this.tip.appendChild(h);
    }
    for (const r of rows) {
      const row = document.createElement("div");
      row.className = "tip-row";
      if (r.color) {
        const key = document.createElement("i");
        key.style.background = r.color;
        row.appendChild(key);
      }
      const v = document.createElement("strong");
      v.textContent = r.value;
      const l = document.createElement("span");
      l.textContent = r.label;
      row.append(v, l);
      this.tip.appendChild(row);
    }
    this.tip.hidden = false;
    const w = this.host.clientWidth;
    const tw = this.tip.offsetWidth;
    const left = x + 14 + tw > w ? x - 14 - tw : x + 14;
    this.tip.style.left = `${Math.max(0, left)}px`;
    this.tip.style.top = `${Math.max(0, y - 10)}px`;
  }
  hideTip() { this.tip.hidden = true; }
  empty(text) {
    const w = this.size();
    txt(this.svg, w / 2, this.height / 2, text, { class: "chart-empty", "text-anchor": "middle" });
  }
}

// ---------------- line chart ----------------
export function lineChart(host, { height = 200 } = {}) {
  const f = new Frame(host, height);
  let opts = null;
  f.draw = () => {
    if (!opts) return;
    const { series, xDomain, xFormat = v => v, yFormat = v => v, yLabel, refs = [], events = [], emptyText = "No data yet" } = opts;
    const all = series.flatMap(s => s.points.filter(p => p[1] !== null));
    if (!all.length) { f.empty(emptyText); return; }
    const w = f.size();
    const m = { l: 44, r: 14, t: 26, b: 24 };
    const iw = w - m.l - m.r, ih = height - m.t - m.b;
    const [x0, x1] = xDomain || [Math.min(...all.map(p => p[0])), Math.max(...all.map(p => p[0]))];
    let yMax = opts.yMax ?? Math.max(...all.map(p => p[1]), ...refs.map(r => r.y * 1.15)) * 1.05;
    const { ticks: yt } = coverTicks(yMax, 4);
    yMax = yt[yt.length - 1];
    const X = v => m.l + ((v - x0) / (x1 - x0 || 1)) * iw;
    const Y = v => m.t + ih - (Math.min(v, yMax) / yMax) * ih;

    f.svg.setAttribute("aria-label", opts.ariaLabel || series.map(s => s.name).join(", "));
    const g = el("g", {}, f.svg);
    for (const t of yt) {
      el("line", { x1: m.l, x2: w - m.r, y1: Y(t), y2: Y(t), class: t === 0 ? "axis" : "grid" }, g);
      txt(g, m.l - 8, Y(t) + 4, yFormat(t), { class: "tick", "text-anchor": "end" });
    }
    if (yLabel) txt(g, m.l - 8, 11, yLabel, { class: "tick unit", "text-anchor": "end" });
    const xt = opts.xTicks || niceTicks(x0, x1, Math.max(2, Math.floor(iw / 90))).ticks;
    for (const t of xt) txt(g, X(t), height - 6, xFormat(t), { class: "tick", "text-anchor": "middle" });

    for (const r of refs) {
      el("line", { x1: m.l, x2: w - m.r, y1: Y(r.y), y2: Y(r.y), class: "ref" }, g);
      txt(g, m.l + 6, Y(r.y) - 5, r.label, { class: "ref-label", "text-anchor": "start" });
    }

    for (const s of series) {
      const segs = [];
      let cur = [];
      for (const p of s.points) {
        if (p[1] === null) { if (cur.length) segs.push(cur); cur = []; }
        else cur.push(p);
      }
      if (cur.length) segs.push(cur);
      for (const seg of segs) {
        const d = seg.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("");
        if (series.length === 1 && seg.length > 1) {
          el("path", { d: `${d}L${X(seg[seg.length - 1][0]).toFixed(1)},${Y(0)}L${X(seg[0][0]).toFixed(1)},${Y(0)}Z`, fill: s.color, class: "area" }, g);
        }
        el("path", { d, stroke: s.color, class: "line" }, g);
      }
      if (opts.markers) {
        for (const p of s.points) if (p[1] !== null) el("circle", { cx: X(p[0]), cy: Y(p[1]), r: 4, fill: s.color, class: "end-dot" }, g);
      } else {
        const lastP = [...s.points].reverse().find(p => p[1] !== null);
        if (lastP) el("circle", { cx: X(lastP[0]), cy: Y(lastP[1]), r: 4, fill: s.color, class: "end-dot" }, g);
      }
    }

    for (const e of events) {
      if (e.x < x0 || e.x > x1) continue;
      const cx = X(e.x);
      el("line", { x1: cx, x2: cx, y1: m.t, y2: m.t + ih, class: `event-line ${e.kind}` }, g);
      el("circle", { cx, cy: m.t, r: 4, class: `event-dot ${e.kind}` }, g);
    }

    // crosshair
    const cross = el("line", { y1: m.t, y2: m.t + ih, class: "crosshair", visibility: "hidden" }, g);
    const hit = el("rect", { x: m.l, y: 0, width: iw, height, fill: "transparent" }, f.svg);
    const ref = series[0].points;
    hit.addEventListener("pointermove", ev => {
      const rect = f.svg.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const xv = x0 + ((px - m.l) / iw) * (x1 - x0);
      let best = 0, bd = Infinity;
      ref.forEach((p, i) => { const dd = Math.abs(p[0] - xv); if (dd < bd) { bd = dd; best = i; } });
      const xs = ref[best][0];
      cross.setAttribute("x1", X(xs)); cross.setAttribute("x2", X(xs));
      cross.setAttribute("visibility", "visible");
      const rows = series.map(s => {
        const p = s.points.find(q => q[0] === xs) || s.points[best];
        return { color: s.color, value: p && p[1] !== null ? yFormat(p[1], true) : "no echo", label: s.name };
      });
      const ev2 = events.filter(e => Math.abs(X(e.x) - X(xs)) < 6);
      ev2.forEach(e => rows.push({ value: e.label, label: "warning" }));
      f.showTip(X(xs), ev.clientY - rect.top, rows, xFormat(xs, true));
    });
    hit.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); f.hideTip(); });
  };
  return { update(o) { opts = o; f.draw(); } };
}

// ---------------- grouped columns ----------------
// categories: [{id,label}], series: [{name,color,values:[{v, lo, hi, n, note}]}]
export function columnChart(host, { height = 230 } = {}) {
  const f = new Frame(host, height);
  let opts = null;
  f.draw = () => {
    if (!opts) return;
    const { categories, series, yMax = 1, yFormat = v => `${Math.round(v * 100)}%`, target, emptyText = "No labelled trials yet" } = opts;
    const anyVal = series.some(s => s.values.some(v => v && v.v !== null));
    if (!categories.length || !anyVal) { f.empty(emptyText); return; }
    const w = f.size();
    const m = { l: 44, r: 14, t: 22, b: 30 };
    const iw = w - m.l - m.r, ih = height - m.t - m.b;
    const Y = v => m.t + ih - (v / yMax) * ih;
    const g = el("g", {}, f.svg);
    f.svg.setAttribute("aria-label", opts.ariaLabel || "Column chart");
    for (const t of niceTicks(0, yMax, 4).ticks) {
      el("line", { x1: m.l, x2: w - m.r, y1: Y(t), y2: Y(t), class: t === 0 ? "axis" : "grid" }, g);
      txt(g, m.l - 8, Y(t) + 4, yFormat(t), { class: "tick", "text-anchor": "end" });
    }
    const band = iw / categories.length;
    const bw = Math.min(24, (band * 0.7) / series.length);
    const gap = 2;
    const groupW = series.length * bw + (series.length - 1) * gap;
    categories.forEach((c, ci) => {
      const gx = m.l + band * ci + (band - groupW) / 2;
      txt(g, m.l + band * ci + band / 2, height - 10, c.label, { class: "tick cat", "text-anchor": "middle" });
      series.forEach((s, si) => {
        const val = s.values[ci];
        if (!val || val.v === null) return;
        const x = gx + si * (bw + gap);
        const y = Y(val.v), y0 = Y(0);
        const r = Math.min(4, (y0 - y) / 2, bw / 2);
        const path = y0 - y < 0.5 ? "" :
          `M${x},${y0}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${y0}Z`;
        const bar = el("path", { d: path, fill: s.color, class: "bar", tabindex: 0 }, g);
        if (val.lo !== null && val.lo !== undefined) {
          const cx = x + bw / 2;
          el("line", { x1: cx, x2: cx, y1: Y(val.lo), y2: Y(val.hi), class: "whisker" }, g);
          el("line", { x1: cx - 3, x2: cx + 3, y1: Y(val.lo), y2: Y(val.lo), class: "whisker" }, g);
          el("line", { x1: cx - 3, x2: cx + 3, y1: Y(val.hi), y2: Y(val.hi), class: "whisker" }, g);
        }
        if (opts.labels !== false && bw >= 14) txt(g, x + bw / 2, Math.min(Y(val.hi ?? val.v), y) - 5, yFormat(val.v), { class: "bar-label", "text-anchor": "middle" });
        const hit = el("rect", { x: x - 2, y: m.t, width: bw + 4, height: ih, fill: "transparent" }, g);
        const show = ev => {
          const rect = f.svg.getBoundingClientRect();
          const rows = [{ color: s.color, value: yFormat(val.v, true), label: s.name }];
          if (val.lo !== null && val.lo !== undefined) rows.push({ value: `${yFormat(val.lo, true)} – ${yFormat(val.hi, true)}`, label: "95% CI" });
          if (val.n !== undefined) rows.push({ value: String(val.n), label: "trials" });
          if (val.note) rows.push({ value: val.note, label: "" });
          bar.classList.add("hover");
          f.showTip(x + bw / 2, (ev?.clientY ? ev.clientY - rect.top : y), rows, c.label);
        };
        hit.addEventListener("pointermove", show);
        hit.addEventListener("pointerleave", () => { bar.classList.remove("hover"); f.hideTip(); });
        bar.addEventListener("focus", () => show());
        bar.addEventListener("blur", () => { bar.classList.remove("hover"); f.hideTip(); });
      });
    });
    if (target !== undefined) {
      el("line", { x1: m.l, x2: w - m.r, y1: Y(target.v), y2: Y(target.v), class: "ref" }, g);
      if (target.label) txt(g, w - m.r, Y(target.v) - 5, target.label, { class: "ref-label", "text-anchor": "end" });
    }
  };
  return { update(o) { opts = o; f.draw(); } };
}

// ---------------- histogram ----------------
export function histogram(host, { height = 200 } = {}) {
  const f = new Frame(host, height);
  let opts = null;
  f.draw = () => {
    if (!opts) return;
    const { values, color = "var(--s1)", unit = "ms", ref, emptyText = "No latency data yet" } = opts;
    if (!values.length) { f.empty(emptyText); return; }
    const w = f.size();
    const m = { l: 44, r: 14, t: 26, b: 26 };
    const iw = w - m.l - m.r, ih = height - m.t - m.b;
    const vmax = Math.max(...values);
    const refInside = ref && ref.x <= vmax * 3; // keep the distribution readable when the limit is far away
    const maxV = refInside ? Math.max(vmax, ref.x * 1.05) : vmax * 1.1;
    const { ticks: xt, step } = niceTicks(0, maxV, Math.max(4, Math.min(10, Math.floor(iw / 50))));
    const xMax = xt[xt.length - 1] + (xt[xt.length - 1] < maxV ? step : 0);
    const binW = opts.binWidth || Math.max(step / 2, 0.5);
    const nb = Math.ceil(xMax / binW);
    const bins = Array.from({ length: nb }, (_, i) => ({ a: i * binW, b: (i + 1) * binW, n: 0 }));
    values.forEach(v => { const i = Math.min(nb - 1, Math.floor(v / binW)); bins[i].n++; });
    const yMaxRaw = Math.max(...bins.map(b => b.n));
    const { ticks: yt } = coverTicks(Math.max(1, yMaxRaw), 4);
    const yMax = yt[yt.length - 1] || 1;
    const X = v => m.l + (v / (nb * binW)) * iw;
    const Y = v => m.t + ih - (v / yMax) * ih;
    const g = el("g", {}, f.svg);
    f.svg.setAttribute("aria-label", opts.ariaLabel || "Histogram");
    for (const t of yt) {
      el("line", { x1: m.l, x2: w - m.r, y1: Y(t), y2: Y(t), class: t === 0 ? "axis" : "grid" }, g);
      txt(g, m.l - 8, Y(t) + 4, String(t), { class: "tick", "text-anchor": "end" });
    }
    txt(g, m.l - 8, 11, "trials", { class: "tick unit", "text-anchor": "end" });
    for (const t of xt) if (t <= nb * binW) txt(g, X(t), height - 8, `${t}`, { class: "tick", "text-anchor": "middle" });
    txt(g, w - m.r, height - 8, unit, { class: "tick unit", "text-anchor": "end" });
    bins.forEach(b => {
      if (!b.n) return;
      const x = X(b.a) + 1, bw = Math.max(1, X(b.b) - X(b.a) - 2);
      const y = Y(b.n), y0 = Y(0);
      const r = Math.min(4, bw / 2, (y0 - y) / 2);
      const bar = el("path", { d: `M${x},${y0}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${y0}Z`, fill: color, class: "bar" }, g);
      const hit = el("rect", { x: X(b.a), y: m.t, width: Math.max(8, X(b.b) - X(b.a)), height: ih, fill: "transparent" }, g);
      hit.addEventListener("pointermove", ev => {
        const rect = f.svg.getBoundingClientRect();
        bar.classList.add("hover");
        f.showTip(x + bw / 2, ev.clientY - rect.top, [{ color, value: String(b.n), label: "trials" }], `${+b.a.toFixed(2)}–${+b.b.toFixed(2)} ${unit}`);
      });
      hit.addEventListener("pointerleave", () => { bar.classList.remove("hover"); f.hideTip(); });
    });
    if (ref && refInside && ref.x <= nb * binW) {
      el("line", { x1: X(ref.x), x2: X(ref.x), y1: m.t, y2: m.t + ih, class: "ref" }, g);
      txt(g, X(ref.x) - 5, m.t + 10, ref.label, { class: "ref-label", "text-anchor": "end" });
    } else if (ref) {
      txt(g, w - m.r, 11, `${ref.label} → off scale, every value is far below it`, { class: "ref-label", "text-anchor": "end" });
    }
  };
  return { update(o) { opts = o; f.draw(); } };
}
