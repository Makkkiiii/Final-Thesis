// Top-down "radar" of the defender's view: sensing cone, range rings, threshold zone,
// the obstacle the ultrasonic actually measures, and the hazard the warning CLAIMS.

const NS = "http://www.w3.org/2000/svg";
const W = 600, H = 440, CX = 300, SY = 360;   // sensor position (front bumper of ego)
const RANGE = 250;                              // cm shown
const SCALE = 320 / RANGE;                      // px per cm
const SPREAD = 38 * Math.PI / 180;              // half-angle of the drawn sector
const BEAM = 15 * Math.PI / 180;                // HC-SR04 effective half-angle

const el = (tag, attrs = {}, parent) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
};
const yOf = d => SY - Math.min(d, RANGE) * SCALE;
const arc = (r, a = SPREAD) => {
  const x0 = CX - r * Math.sin(a), y0 = SY - r * Math.cos(a);
  const x1 = CX + r * Math.sin(a), y1 = y0;
  return `M${x0.toFixed(1)},${y0.toFixed(1)}A${r},${r} 0 0 1 ${x1.toFixed(1)},${y1.toFixed(1)}`;
};
const sector = (r, a) => `M${CX},${SY}L${(CX - r * Math.sin(a)).toFixed(1)},${(SY - r * Math.cos(a)).toFixed(1)}A${r},${r} 0 0 1 ${(CX + r * Math.sin(a)).toFixed(1)},${(SY - r * Math.cos(a)).toFixed(1)}Z`;

function carShape(parent, cls, w = 74, h = 40) {
  const g = el("g", { class: cls }, parent);
  el("rect", { x: -w / 2, y: -h, width: w, height: h, rx: 9, class: "car-body" }, g);
  el("rect", { x: -w / 2 + 9, y: -h + 7, width: w - 18, height: 10, rx: 3, class: "car-glass" }, g);
  el("rect", { x: -w / 2 + 4, y: -5, width: 12, height: 4, rx: 2, class: "car-lamp" }, g);
  el("rect", { x: w / 2 - 16, y: -5, width: 12, height: 4, rx: 2, class: "car-lamp" }, g);
  return g;
}

export function createRadar(host) {
  host.innerHTML = "";
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "radar-svg", role: "img", "aria-label": "Top-down view of the defender's forward sensing zone" }, host);

  const defs = el("defs", {}, svg);
  const grad = el("radialGradient", { id: "beamGrad", cx: CX, cy: SY, r: RANGE * SCALE, gradientUnits: "userSpaceOnUse" }, defs);
  el("stop", { offset: "0", style: "stop-color:var(--hud);stop-opacity:.28" }, grad);
  el("stop", { offset: "1", style: "stop-color:var(--hud);stop-opacity:0" }, grad);

  // lanes
  const lanes = el("g", { class: "lanes" }, svg);
  for (const x of [CX - 120, CX + 120]) el("line", { x1: x, x2: x, y1: 0, y2: H, class: "lane" }, lanes);
  for (const x of [CX - 250, CX + 250]) el("line", { x1: x, x2: x, y1: 0, y2: H, class: "lane edge" }, lanes);

  // sector, threshold zone, beam
  el("path", { d: sector(RANGE * SCALE, SPREAD), class: "sector" }, svg);
  const thrZone = el("path", { d: sector(100 * SCALE, SPREAD), class: "thr-zone" }, svg);
  el("path", { d: sector(RANGE * SCALE, BEAM), fill: "url(#beamGrad)", class: "beam" }, svg);
  const sweep = el("path", { d: sector(RANGE * SCALE, BEAM), class: "sweep" }, svg);

  // range rings
  const rings = el("g", { class: "rings" }, svg);
  for (let d = 50; d <= RANGE; d += 50) {
    el("path", { d: arc(d * SCALE), class: "ring" }, rings);
    const t = el("text", { x: CX - d * SCALE * Math.sin(SPREAD) - 6, y: SY - d * SCALE * Math.cos(SPREAD) + 4, class: "ring-label", "text-anchor": "end" }, rings);
    t.textContent = `${d}`;
  }
  const unit = el("text", { x: CX - RANGE * SCALE * Math.sin(SPREAD) - 6, y: SY - RANGE * SCALE * Math.cos(SPREAD) - 12, class: "ring-label", "text-anchor": "end" }, rings);
  unit.textContent = "cm";
  for (const a of [-SPREAD, SPREAD]) {
    el("line", { x1: CX, y1: SY, x2: CX + RANGE * SCALE * Math.sin(a), y2: SY - RANGE * SCALE * Math.cos(a), class: "spoke" }, rings);
  }
  const thrRing = el("path", { d: arc(100 * SCALE), class: "thr-ring" }, svg);
  const thrLabel = el("text", { class: "thr-label", "text-anchor": "start" }, svg);

  // echo trail
  const trail = el("g", { class: "trail" }, svg);

  // claimed hazard (ghost)
  const claim = el("g", { class: "claim", visibility: "hidden" }, svg);
  carShape(claim, "ghost");
  const claimLabel = el("text", { x: 0, y: -48, class: "claim-label", "text-anchor": "middle" }, claim);

  // measured obstacle
  const obstacle = el("g", { class: "obstacle", visibility: "hidden" }, svg);
  carShape(obstacle, "target");
  const obsLabel = el("text", { x: 52, y: -14, class: "obs-label" }, obstacle);

  // delta bracket
  const bracket = el("g", { class: "bracket", visibility: "hidden" }, svg);
  const brLine = el("line", { class: "br-line" }, bracket);
  const brText = el("text", { class: "br-text" }, bracket);

  // ego vehicle
  const ego = el("g", { transform: `translate(${CX},${SY + 62})` }, svg);
  carShape(ego, "ego", 80, 62);
  el("circle", { cx: CX, cy: SY, r: 4, class: "sensor" }, svg);

  let thr = 100;
  let lastPulse = null;
  let staleTimer = null;

  function setThreshold(t) {
    thr = Number(t) || 100;
    thrZone.setAttribute("d", sector(Math.min(thr, RANGE) * SCALE, SPREAD));
    thrRing.setAttribute("d", arc(Math.min(thr, RANGE) * SCALE));
    const a = SPREAD;
    thrLabel.setAttribute("x", (CX + Math.min(thr, RANGE) * SCALE * Math.sin(a) + 8).toFixed(1));
    thrLabel.setAttribute("y", (SY - Math.min(thr, RANGE) * SCALE * Math.cos(a) + 4).toFixed(1));
    thrLabel.textContent = `THRESHOLD ${Math.round(thr)}`;
  }

  function setObstacle(d) {
    if (d === null || d === undefined) {
      obstacle.setAttribute("visibility", "hidden");
      return;
    }
    obstacle.setAttribute("visibility", "visible");
    obstacle.setAttribute("transform", `translate(${CX},${yOf(d).toFixed(1)})`);
    obstacle.classList.toggle("inside", d <= thr);
    obstacle.classList.toggle("beyond", d > RANGE);
    obsLabel.textContent = d > RANGE ? `> ${RANGE} cm` : `${d.toFixed(1)} cm`;
  }

  function setTrail(samples) {
    trail.replaceChildren();
    const recent = samples.slice(-24);
    recent.forEach((s, i) => {
      if (s.d_cm === null || s.d_cm > RANGE) return;
      const age = (recent.length - i) / recent.length;
      el("rect", { x: CX - 36, y: yOf(s.d_cm) - 1, width: 72, height: 2, rx: 1, class: "echo", opacity: (0.55 * (1 - age) + 0.05).toFixed(2) }, trail);
    });
  }

  function setDecision(t) {
    if (!t) {
      claim.setAttribute("visibility", "hidden");
      bracket.setAttribute("visibility", "hidden");
      svg.classList.remove("accept", "reject");
      return;
    }
    if (t.thr_cm) setThreshold(t.thr_cm);
    svg.classList.remove("accept", "reject", "pulse");
    void svg.getBoundingClientRect(); // restart animation
    svg.classList.add(t.decision === "ACCEPT" ? "accept" : "reject", "pulse");
    clearTimeout(lastPulse);
    lastPulse = setTimeout(() => svg.classList.remove("pulse"), 1400);
    // the claim belongs to one warning; fade it once the scene has moved on
    clearTimeout(staleTimer);
    claim.classList.remove("stale");
    bracket.classList.remove("stale");
    staleTimer = setTimeout(() => { claim.classList.add("stale"); bracket.classList.add("stale"); }, 5000);

    if (t.claim_cm !== null && t.claim_cm !== undefined) {
      claim.setAttribute("visibility", "visible");
      claim.setAttribute("transform", `translate(${CX},${yOf(t.claim_cm).toFixed(1)})`);
      claimLabel.textContent = `CLAIMED ${Math.round(t.claim_cm)} cm`;
      if (t.d_cm !== null && t.d_cm !== undefined && Math.abs(t.d_cm - t.claim_cm) > 3) {
        const x = CX + 64;
        const y1 = yOf(t.claim_cm) - 20, y2 = yOf(Math.min(t.d_cm, RANGE)) - 20;
        brLine.setAttribute("x1", x); brLine.setAttribute("x2", x);
        brLine.setAttribute("y1", y1); brLine.setAttribute("y2", y2);
        brText.setAttribute("x", x + 8); brText.setAttribute("y", (y1 + y2) / 2 + 4);
        brText.textContent = `Δ ${Math.abs(t.d_cm - t.claim_cm).toFixed(0)} cm`;
        bracket.setAttribute("visibility", "visible");
      } else bracket.setAttribute("visibility", "hidden");
    } else {
      claim.setAttribute("visibility", "hidden");
      bracket.setAttribute("visibility", "hidden");
    }
  }

  setThreshold(100);
  return { setThreshold, setObstacle, setTrail, setDecision, sweep };
}
