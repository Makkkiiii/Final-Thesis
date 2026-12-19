// Live sensor view: a chase-camera scene in the style of a car's driver-assist display.
// The defender is seen from behind and above; the ultrasonic sensor pings forward,
// pulses travel along the road and echo off whatever it measures. The hazard a received
// warning CLAIMS is drawn as a ghost car so claim and reality can be compared at a glance.
// World units are centimetres: x = lateral, y = up, z = forward from the defender's sensor.

const RANGE = 250;                 // cm the HC-SR04 is drawn to
const BEAM = 15 * Math.PI / 180;   // effective half-angle of the sensor
const LANE = 62;                   // half width of the defender's lane
const ROAD = 190;                  // half width of the drawn road
const CAR = { w: 58, l: 92, body: 17, h: 31 };
const EGO = { w: 60, l: 96, body: 16, h: 29 };
const PING_MS = 420, PULSE_MS = 900;

const PALETTE = {
  light: {
    bgTop: "#e7e6e2", bgBottom: "#f6f5f2", road: "#d9d8d3", roadFar: "#e6e5e1", shoulder: "#ecebe7",
    line: "#ffffff", lineSoft: "rgba(255,255,255,.75)", text: "#77766f", textStrong: "#202020",
    carTop: "#fdfdfc", carRear: "#e9e9e6", carLow: "#cfcfcb", glass: "#2b2e33", glassHi: "#4a5058",
    egoTop: "#3a3a39", egoRear: "#2a2a29", egoLow: "#1c1c1b", egoGlass: "#121314",
    shadow: "rgba(30,30,25,.28)", tyre: "#1d1d1d", beam: "32,32,32",
    chipBg: "rgba(255,255,255,.94)", chipText: "#202020", chipSub: "#7d7d7d",
  },
  dark: {
    bgTop: "#121212", bgBottom: "#1b1b1a", road: "#262625", roadFar: "#1f1f1e", shoulder: "#191918",
    line: "#5a5a57", lineSoft: "rgba(140,140,135,.55)", text: "#8a8984", textStrong: "#ecece8",
    carTop: "#e9e9e5", carRear: "#c9c9c4", carLow: "#9d9d98", glass: "#1a1c1f", glassHi: "#3a3f46",
    egoTop: "#d9d8d3", egoRear: "#bdbcb7", egoLow: "#8d8c88", egoGlass: "#16181a",
    shadow: "rgba(0,0,0,.5)", tyre: "#0c0c0c", beam: "236,236,232",
    chipBg: "rgba(36,36,35,.94)", chipText: "#ecece8", chipSub: "#9a9994",
  }
};

import { DistanceTracker } from "./sensor-track.js";

const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function createSensorView(host, statusEl) {
  host.replaceChildren();
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Live view of the defender's ultrasonic sensor: measured object, warning zone and the hazard claimed by the last warning");
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tracker = new DistanceTracker();

  const s = {
    W: 0, H: 0, dpr: 1, f: 1, cx: 0, cy: 0,
    thr: 100,
    target: null, shown: null,      // tracked distance (target) and its smoothed display value
    vel: 0, vis: 0,                 // spring velocity, and how visible the object is (fades in/out)
    lastSampleAt: 0,
    claim: null,                    // { d, accepted, at }
    pulses: [], lastPing: 0,
    echoFlash: 0, decisionFlash: null,
    pal: PALETTE.light, accent: "#ff682c", green: "#1d8048",
    liveState: "",
  };

  function readTheme() {
    s.pal = document.documentElement.dataset.theme === "dark" ? PALETTE.dark : PALETTE.light;
    s.accent = cssVar("--ember") || "#ff682c";
    s.green = cssVar("--green") || "#1d8048";
  }
  readTheme();
  const mo = new MutationObserver(readTheme);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  const CAM = { z: -620, y: 400, sin: Math.sin(31 * Math.PI / 180), cos: Math.cos(31 * Math.PI / 180) };
  function resize() {
    const r = host.getBoundingClientRect();
    s.W = Math.max(280, r.width); s.H = Math.max(300, r.height);
    s.dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(s.W * s.dpr); canvas.height = Math.round(s.H * s.dpr);
    canvas.style.width = `${s.W}px`; canvas.style.height = `${s.H}px`;
    // camera: high behind the car, pitched down. Fit the far end of the range near the top
    // and the defender's rear near the bottom, then make sure the lane still fits the width.
    const uOf = (y, z) => { const dy = y - CAM.y, dz = z - CAM.z; return (dy * CAM.cos + dz * CAM.sin) / (-dy * CAM.sin + dz * CAM.cos); };
    const yTop = 0.17 * s.H, yBot = 0.95 * s.H;
    const uTop = uOf(0, RANGE + 25), uBot = uOf(0, -EGO.l - 6);
    s.f = (yBot - yTop) / (uTop - uBot);
    const depth0 = -(0 - CAM.y) * CAM.sin + (0 - CAM.z) * CAM.cos;
    const fW = (s.W / 2 - 16) / ((LANE + 70) / depth0);
    if (fW < s.f) {
      // narrow panel: the width limits the scale, so centre the scene vertically instead
      s.f = fW;
      const span = s.f * (uTop - uBot);
      s.cy = (yTop + yBot) / 2 - span / 2 + s.f * uTop;
    } else s.cy = yTop + s.f * uTop;
    s.cx = s.W / 2;
  }
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  // ---------- projection ----------
  
  function P(x, y, z) {
    const dy = y - CAM.y, dz = z - CAM.z;
    const depth = -dy * CAM.sin + dz * CAM.cos;
    const up = dy * CAM.cos + dz * CAM.sin;
    return [s.cx + (s.f * x) / depth, s.cy - (s.f * up) / depth, depth];
  }
  function poly(pts, fill, stroke, lw = 1, round = 0) {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.closePath();
    if (fill) {
      ctx.fillStyle = fill; ctx.fill();
      if (round) { ctx.lineJoin = "round"; ctx.strokeStyle = fill; ctx.lineWidth = round; ctx.stroke(); }
    }
    if (stroke) { ctx.lineJoin = "round"; ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
  }
  const groundQuad = (x0, x1, z0, z1) => [P(x0, 0, z0), P(x1, 0, z0), P(x1, 0, z1), P(x0, 0, z1)];
  function groundLine(x0, z0, x1, z1, color, width, dash) {
    const a = P(x0, 0, z0), b = P(x1, 0, z1);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash || []); ctx.stroke(); ctx.setLineDash([]);
  }
  function arcPts(r, a0 = -BEAM, a1 = BEAM, n = 28) {
    const out = [];
    for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * (i / n); out.push(P(Math.sin(a) * r, 0.5, Math.cos(a) * r)); }
    return out;
  }

  // ---------- scene parts ----------
  function drawGround() {
    const p = s.pal;
    const bg = ctx.createLinearGradient(0, 0, 0, s.H);
    bg.addColorStop(0, p.bgTop); bg.addColorStop(1, p.bgBottom);
    ctx.fillStyle = bg; ctx.fillRect(0, 0, s.W, s.H);

    // road surface, fading into the distance
    const far = P(0, 0, 520)[1], near = P(0, 0, -260)[1];
    const rg = ctx.createLinearGradient(0, far, 0, near);
    rg.addColorStop(0, p.roadFar); rg.addColorStop(1, p.road);
    poly(groundQuad(-ROAD, ROAD, -260, 520), rg);
    poly(groundQuad(-ROAD - 40, -ROAD, -260, 520), p.shoulder);
    poly(groundQuad(ROAD, ROAD + 40, -260, 520), p.shoulder);

    // lane markings: solid edges, dashed lane dividers
    groundLine(-ROAD, -260, -ROAD, 520, p.line, 2.2);
    groundLine(ROAD, -260, ROAD, 520, p.line, 2.2);
    for (const x of [-LANE, LANE]) {
      for (let z = -240; z < 520; z += 60) {
        poly(groundQuad(x - 2, x + 2, z, z + 32), p.lineSoft);
      }
    }
  }

  function drawZoneAndScale() {
    const p = s.pal;
    const thr = clamp(s.thr, 10, RANGE);
    const inside = s.shown !== null && s.shown <= s.thr;
    // warning zone painted on the lane
    const zg = ctx.createLinearGradient(0, P(0, 0, thr)[1], 0, P(0, 0, 0)[1]);
    const zc = inside ? s.accent : `rgb(${p.beam})`;
    zg.addColorStop(0, hexA(zc, inside ? .26 : .07));
    zg.addColorStop(1, hexA(zc, inside ? .06 : .02));
    poly(groundQuad(-LANE + 4, LANE - 4, 0, thr), zg);
    // threshold line + label
    groundLine(-LANE + 4, thr, LANE - 4, thr, inside ? s.accent : p.textStrong, 1.6, [7, 5]);
    const lt = P(LANE + 22, 0, thr);
    ctx.font = "500 11.5px Geist, sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillStyle = inside ? s.accent : p.textStrong;
    groundLine(LANE + 4, thr, LANE + 16, thr, inside ? s.accent : p.textStrong, 1.6);
    ctx.fillText(s.W < 520 ? `${Math.round(s.thr)} cm` : `Threshold ${Math.round(s.thr)} cm`, lt[0], lt[1]);

    // distance marks along the lane edge
    ctx.font = "400 11px Geist, sans-serif"; ctx.textAlign = "left"; ctx.fillStyle = p.text;
    for (let d = 50; d <= RANGE; d += 50) {
      if (Math.abs(d - s.thr) < 22) continue;
      groundLine(LANE + 4, d, LANE + 16, d, p.text, 1);
      const q = P(LANE + 22, 0, d);
      ctx.fillText(`${d}`, q[0], q[1]);
    }
  }

  function drawBeam(now) {
    const p = s.pal;
    // static cone
    const cone = [P(0, 0.5, 0), ...arcPts(RANGE)];
    const g = ctx.createLinearGradient(0, P(0, 0, 0)[1], 0, P(0, 0, RANGE)[1]);
    g.addColorStop(0, `rgba(${p.beam},.13)`); g.addColorStop(1, `rgba(${p.beam},0)`);
    poly(cone, g);
    for (const a of [-BEAM, BEAM]) groundLine(0, 0, Math.sin(a) * RANGE, Math.cos(a) * RANGE, `rgba(${p.beam},.18)`, 1);

    if (reduced) return;
    // emit pings while samples are arriving
    const live = now - s.lastSampleAt < 1500;
    if (live && now - s.lastPing > PING_MS) { s.lastPing = now; s.pulses.push({ t0: now, hit: false }); }
    const stop = s.target === null || s.shown === null ? RANGE : clamp(s.shown, 0, RANGE);
    s.pulses = s.pulses.filter(pl => now - pl.t0 < PULSE_MS * 2);
    for (const pl of s.pulses) {
      const k = (now - pl.t0) / PULSE_MS;            // 0..1 outbound, 1..2 return
      let r, alpha;
      if (k <= 1) {
        r = k * RANGE;
        if (r >= stop) {
          if (!pl.hit && s.target !== null && s.shown <= RANGE) { pl.hit = true; s.echoFlash = 1; pl.tHit = now; }
          if (pl.hit) continue;
        }
        alpha = 0.7 * (1 - k * 0.75);
      } else continue;
      ctx.lineWidth = 2.2; ctx.strokeStyle = hexA(s.green, alpha);
      const pts = arcPts(r); ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.stroke();
    }
    // echoes travelling back to the sensor
    for (const pl of s.pulses) {
      if (!pl.hit) continue;
      const k = (now - pl.tHit) / (PULSE_MS * stop / RANGE || 1);
      if (k > 1) continue;
      const r = stop * (1 - k);
      ctx.lineWidth = 1.4; ctx.strokeStyle = hexA(s.accent, 0.5 * (1 - k));
      const pts = arcPts(r, -BEAM * 0.6, BEAM * 0.6, 16); ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.stroke();
    }
  }

  // a car seen from behind and above: shadow, lower body, cabin, rear glass, lights, tyres
  function drawCar(z0, spec, look) {
    const { w, l, body, h } = spec;
    const x0 = -w / 2, x1 = w / 2, z1 = z0 + l;
    const p = s.pal;
    ctx.save();
    ctx.globalAlpha = look.alpha ?? 1;

    if (!look.ghost) {
      ctx.save(); ctx.filter = "blur(7px)";
      poly(groundQuad(x0 - 6, x1 + 6, z0 - 8, z1 + 6), p.shadow);
      ctx.restore();
      // tyres peeking out under the rear
      for (const tx of [x0 + 3, x1 - 15]) poly([P(tx, 0, z0 + 10), P(tx + 12, 0, z0 + 10), P(tx + 12, 9, z0 + 10), P(tx, 9, z0 + 10)], p.tyre);
    }

    const yb = 7;                                   // ground clearance
    const rearLow = [P(x0, yb, z0), P(x1, yb, z0), P(x1, body, z0), P(x0, body, z0)];
    const topLow = [P(x0, body, z0), P(x1, body, z0), P(x1 - 4, body, z1 - 6), P(x1 - 10, body, z1), P(x0 + 10, body, z1), P(x0 + 4, body, z1 - 6)];
    const ci = w * 0.13, cz0 = z0 + l * 0.3, cz1 = z1 - l * 0.22;
    const cabinRear = [P(x0 + ci, body, cz0 - 10), P(x1 - ci, body, cz0 - 10), P(x1 - ci - 4, h, cz0), P(x0 + ci + 4, h, cz0)];
    const roof = [P(x0 + ci + 4, h, cz0), P(x1 - ci - 4, h, cz0), P(x1 - ci - 4, h, cz1), P(x0 + ci + 4, h, cz1)];

    if (look.ghost) {
      ctx.setLineDash([5, 4]);
      const c = look.color;
      poly(topLow, hexA(c, .08), c, 1.4);
      poly(rearLow, hexA(c, .14), c, 1.4);
      poly(cabinRear, hexA(c, .1), c, 1.2);
      poly(roof, hexA(c, .06), c, 1.2);
      ctx.setLineDash([]);
      if (look.crossed) {
        const a = P(x0, body, z0), b = P(x1, yb, z0), c2 = P(x1, body, z0), d = P(x0, yb, z0);
        ctx.strokeStyle = c; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.moveTo(c2[0], c2[1]); ctx.lineTo(d[0], d[1]); ctx.stroke();
      }
      ctx.restore();
      return;
    }

    const top = look.ego ? p.egoTop : p.carTop, rear = look.ego ? p.egoRear : p.carRear, low = look.ego ? p.egoLow : p.carLow;
    poly(topLow, top, null, 1, 6);
    const ry0 = rearLow[3][1], ry1 = rearLow[0][1];
    const rgrad = ctx.createLinearGradient(0, ry0, 0, ry1);
    rgrad.addColorStop(0, rear); rgrad.addColorStop(1, low);
    poly(rearLow, rgrad, null, 1, 5);
    // bumper line
    const bl = [P(x0 + 2, yb + 4, z0 - 0.5), P(x1 - 2, yb + 4, z0 - 0.5)];
    ctx.strokeStyle = look.ego ? "rgba(255,255,255,.08)" : "rgba(0,0,0,.12)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(bl[0][0], bl[0][1]); ctx.lineTo(bl[1][0], bl[1][1]); ctx.stroke();
    // cabin: rear glass and roof
    const gl = ctx.createLinearGradient(0, cabinRear[3][1], 0, cabinRear[0][1]);
    gl.addColorStop(0, look.ego ? p.egoGlass : p.glassHi); gl.addColorStop(1, look.ego ? p.egoGlass : p.glass);
    poly(cabinRear, gl, null, 1, 3);
    const rf = ctx.createLinearGradient(roof[0][0], 0, roof[1][0], 0);
    rf.addColorStop(0, top); rf.addColorStop(0.5, look.ego ? "rgba(255,255,255,.10)" : "#ffffff"); rf.addColorStop(1, top);
    poly(roof, top, null, 1, 4);
    if (!look.ego) poly(roof, rf);
    // windscreen sliver at the front of the roof
    poly([P(x0 + ci + 4, h, cz1), P(x1 - ci - 4, h, cz1), P(x1 - ci, body, cz1 + 14), P(x0 + ci, body, cz1 + 14)], look.ego ? p.egoGlass : p.glass);
    // tail lights
    const lightOn = look.braking ? 1 : 0.55;
    for (const [a, b] of [[x0 + 3, x0 + w * 0.26], [x1 - w * 0.26, x1 - 3]]) {
      const q = [P(a, body - 6, z0 - 0.6), P(b, body - 6, z0 - 0.6), P(b, body - 2, z0 - 0.6), P(a, body - 2, z0 - 0.6)];
      if (look.braking) { ctx.save(); ctx.filter = "blur(5px)"; poly(q, "rgba(255,60,40,.65)"); ctx.restore(); }
      poly(q, `rgba(220,38,38,${lightOn})`);
    }
    // highlight ring when the object is inside the warning zone
    if (look.outline) {
      ctx.save(); ctx.lineJoin = "round";
      poly([...rearLow.slice(0, 2), P(x1, body, z0), P(x1, body, z1), P(x0, body, z1), P(x0, body, z0)], null, look.outline, 2);
      ctx.restore();
    }
    // echo flash on the rear face
    if (look.flash > 0.01) poly(rearLow, hexA(s.accent, 0.35 * look.flash));
    ctx.restore();
  }

  function chip(x, y, title, sub, opts = {}) {
    const p = s.pal;
    ctx.save();
    ctx.font = "500 13px Geist, sans-serif";
    const tw = ctx.measureText(title).width;
    ctx.font = "400 11px Geist, sans-serif";
    const sw = sub ? ctx.measureText(sub).width : 0;
    const w = Math.max(tw, sw) + 22 + (opts.dot ? 12 : 0), hh = sub ? 40 : 26;
    let bx = clamp(x - w / 2, 8, s.W - w - 8), by = clamp(y - hh, 56, s.H - hh - 8);
    ctx.shadowColor = "rgba(0,0,0,.10)"; ctx.shadowBlur = 14; ctx.shadowOffsetY = 3;
    ctx.fillStyle = opts.bg || p.chipBg;
    ctx.beginPath(); ctx.roundRect(bx, by, w, hh, [10, 0, 10, 10]); ctx.fill();
    ctx.shadowColor = "transparent";
    let tx = bx + 11;
    if (opts.dot) { ctx.fillStyle = opts.dot; ctx.beginPath(); ctx.arc(tx + 3.5, by + 13, 3.5, 0, Math.PI * 2); ctx.fill(); tx += 12; }
    ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
    ctx.font = "500 13px Geist, sans-serif"; ctx.fillStyle = opts.color || p.chipText; ctx.fillText(title, tx, by + 17.5);
    if (sub) { ctx.font = "400 11px Geist, sans-serif"; ctx.fillStyle = p.chipSub; ctx.fillText(sub, bx + 11, by + 32); }
    ctx.restore();
  }

  // ---------- frame ----------
  let lastT = performance.now(), raf = 0, running = true;
  function frame(now) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
    updateLive(now);
    if (!host.offsetParent || document.hidden) return;

    // move the drawn object towards the tracked distance on a critically damped spring:
    // no overshoot and no snapping, and it fades in and out instead of popping
    if (s.target !== null) {
      if (s.shown === null || s.vis < 0.02) { s.shown = s.target; s.vel = 0; }
      else { const w = 7; s.vel += (w * w * (s.target - s.shown) - 2 * w * s.vel) * dt; s.shown += s.vel * dt; }
      s.vis = Math.min(1, s.vis + dt * 4);
    } else if (s.shown !== null) {
      s.vis = Math.max(0, s.vis - dt * 3);
      if (s.vis === 0) { s.shown = null; s.vel = 0; }
    }
    s.echoFlash *= Math.exp(-dt * 6);

    ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    drawGround();
    drawZoneAndScale();
    drawBeam(now);

    const inside = s.target !== null && s.shown !== null && s.shown <= s.thr;
    const claimAge = s.claim ? (now - s.claim.at) / 1000 : Infinity;
    const claimAlpha = claimAge < 6 ? 1 : claimAge < 8 ? 1 - (claimAge - 6) / 2 : 0;
    const claimColor = s.claim && !s.claim.accepted ? s.green : s.accent;

    // painter's order: far things first
    // measured object first; the claimed ghost is an outline drawn over it so both stay visible
    if (s.shown !== null && s.shown <= RANGE + 40) drawCar(s.shown, CAR, { braking: inside, outline: inside ? s.accent : null, flash: s.echoFlash, alpha: s.vis });
    if (s.claim && claimAlpha > 0 && s.claim.d <= RANGE + 40) drawCar(s.claim.d, CAR, { ghost: true, color: claimColor, crossed: !s.claim.accepted, alpha: claimAlpha });

    // the defender, its front bumper on the sensor line
    drawCar(-EGO.l, EGO, { ego: true });
    const sp = P(0, EGO.body - 4, 1);
    const pulse = reduced ? 0.6 : 0.5 + 0.5 * Math.sin(now / 160);
    ctx.fillStyle = hexA(s.green, 0.25 * pulse); ctx.beginPath(); ctx.arc(sp[0], sp[1], 9, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = now - s.lastSampleAt < 1500 ? s.green : s.pal.text; ctx.beginPath(); ctx.arc(sp[0], sp[1], 3.6, 0, Math.PI * 2); ctx.fill();

    // labels
    if (s.target === null) {
      const q = P(0, 0, RANGE * 0.62);
      chip(q[0], q[1], "No echo", "nothing within 250 cm");
    } else if (s.shown > RANGE) {
      const q = P(0, 0, RANGE);
      chip(q[0], q[1] - 6, `${s.target.toFixed(1)} cm`, "beyond the drawn range");
    } else {
      const q = P(0, CAR.h, s.shown + CAR.l);
      chip(q[0], q[1] - 12, `${s.target.toFixed(1)} cm`, inside ? "inside warning zone" : "measured", { color: inside ? s.accent : null, dot: inside ? s.accent : s.green });
    }
    if (s.claim && claimAlpha > 0) {
      ctx.save(); ctx.globalAlpha = claimAlpha;
      const q = P(-CAR.w / 2, CAR.body, s.claim.d);
      chip(q[0] - 74, q[1] + 20, `Claimed ${Math.round(s.claim.d)} cm`, s.claim.accepted ? "warning confirmed" : "claim rejected", { color: claimColor });
      ctx.restore();
    }

    // brief tint when a decision lands
    if (s.decisionFlash) {
      const k = (now - s.decisionFlash.at) / 900;
      if (k < 1) {
        const g = ctx.createRadialGradient(s.W / 2, s.H / 2, Math.min(s.W, s.H) * 0.35, s.W / 2, s.H / 2, Math.max(s.W, s.H) * 0.75);
        g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, hexA(s.decisionFlash.color, 0.35 * (1 - k)));
        ctx.fillStyle = g; ctx.fillRect(0, 0, s.W, s.H);
      } else s.decisionFlash = null;
    }
  }
  raf = requestAnimationFrame(frame);

  function updateLive(now) {
    if (!statusEl) return;
    const state = s.lastSampleAt && now - s.lastSampleAt < 1500 ? "live" : "idle";
    if (state === s.liveState) return;
    s.liveState = state;
    statusEl.classList.toggle("on", state === "live");
    statusEl.querySelector("span").textContent = state === "live" ? "Live · HC-SR04" : "No signal";
  }

  // ---------- API (same shape as before) ----------
  return {
    setThreshold(t) { s.thr = Number(t) || 100; },
    // a raw sensor sample; direct = a one-off distance (from a warning, not the sample stream)
    setObstacle(d, direct = false) {
      s.target = direct ? tracker.set(d) : tracker.push(d);
      if (!direct) s.lastSampleAt = performance.now();
    },
    setTrail() {},
    setDecision(t, quiet = false) {
      if (!t) { s.claim = null; return; }
      if (t.thr_cm) s.thr = t.thr_cm;
      const accepted = t.decision === "ACCEPT";
      s.claim = t.claim_cm !== null && t.claim_cm !== undefined ? { d: Number(t.claim_cm), accepted, at: performance.now() } : null;
      if (!quiet) s.decisionFlash = { at: performance.now(), color: accepted ? s.accent : s.green };
    },
    destroy() { running = false; cancelAnimationFrame(raf); ro.disconnect(); mo.disconnect(); }
  };
}

function hexA(color, a) {
  const c = color.trim();
  if (c.startsWith("rgb(")) return c.replace("rgb(", "rgba(").replace(")", `,${a})`);
  let h = c.replace("#", "");
  if (h.length === 3) h = h.split("").map(x => x + x).join("");
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${clamp(a, 0, 1)})`;
}
