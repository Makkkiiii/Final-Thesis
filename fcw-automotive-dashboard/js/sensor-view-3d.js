// Live sensor view, 3D: the same scene as sensor-view.js (the flat fallback), drawn with three.js
// and a real car model (assets/models/cybertruck.glb). The defender is seen from behind and above,
// its ultrasonic sensor pings forward and the measured vehicle sits where the tracked distance says.
// The hazard a received warning CLAIMS is a see-through silhouette, so claim and reality can be compared
// at a glance. World units are centimetres: y = up, z = forward from the defender's sensor.
// The camera looks along +z, so world -x is the right-hand side of the screen.

import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { DistanceTracker } from "./sensor-track.js";

const MODEL = "assets/models/cybertruck.glb";
const RANGE = 250;                 // cm the HC-SR04 is drawn to
const BEAM = 15 * Math.PI / 180;   // effective half-angle of the sensor
const LANE = 62;                   // half width of the defender's lane
const CAR_LEN = 100;               // cm, length the model is scaled to
const PING_MS = 420, PULSE_MS = 900;
const RIGHT = -1;                  // multiply x by this to put something on the right of the screen
const SPEED = 140;                 // cm/s the road scrolls at while the sensor is live (the drive is illustrative)
const AMB_GAP = [6000, 14000];     // ms between background cars joining the road
const MAXV = 240;                  // cm/s the measured vehicle may close or open the gap at, on screen
const FAR = RANGE + 130;           // where a vehicle drives in from / away to, lost in the dark
// A one-way road with three lanes: ours (x from -LANE to +LANE) and a narrower one on each side,
// where vehicles come from when they cut in. US style: white dashes between lanes, solid white edges.
const SIDE = 76;                   // width of each neighbouring lane
const EDGE = LANE + SIDE;          // outer edge lines
const SHOULDER = EDGE + 18;        // outer edge of the paved shoulders
const SIDE_C = LANE + SIDE / 2;    // centre of a neighbouring lane
const DASH = 22, DASH_GAP = 66;    // lane dashes: 1 part line, 3 parts gap, as on US roads
const NEAR = 170;                  // a measured vehicle lost closer than this moves out of our lane rather than pulling away
// other traffic is painted; only the defender keeps the model's own white steel
const PAINTS = ["#8f1d21", "#1f3a5f", "#3b3e44", "#aeb2b8", "#2c4b3c", "#6b2737", "#c2a878", "#2f6fa8", "#55585e", "#a4471d"];
const paint = () => PAINTS[Math.floor(Math.random() * PAINTS.length)];

const PALETTE = {
  bg: "#101211", asphalt: "#1b1c1e", white: "#e6e6e1",
  tick: "#7d7d78", beam: "#ffffff", ink: "#f2f2ee", shadow: 0.5,
};

const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const flat = (w, l) => { const g = new THREE.PlaneGeometry(w, l); g.rotateX(-Math.PI / 2); return g; };

// a flat quad on the road whose alpha fades from a0 (far edge) to a1 (near edge)
function fadeMaterial(a0, a1) {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    uniforms: { uColor: { value: new THREE.Color() }, uA0: { value: a0 }, uA1: { value: a1 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
    fragmentShader: "uniform vec3 uColor; uniform float uA0, uA1; varying vec2 vUv; void main(){ gl_FragColor = vec4(uColor, mix(uA0, uA1, vUv.y)); }",
  });
}

// the sensor's beam on the road: a fan fading with distance, with the outgoing sonar pulses
// (green) and the returning echoes (ember) drawn as rings inside it
function beamMaterial() {
  const slots = () => [0, 0, 0, 0, 0].map(() => new THREE.Vector2(-10, 0));   // (radius, alpha)
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    uniforms: {
      uBeam: { value: new THREE.Color() }, uGreen: { value: new THREE.Color() }, uEmber: { value: new THREE.Color() },
      uPulse: { value: slots() }, uEcho: { value: slots() },
    },
    vertexShader: "varying vec2 vP; void main(){ vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
    fragmentShader: `
      uniform vec3 uBeam, uGreen, uEmber; uniform vec2 uPulse[5]; uniform vec2 uEcho[5];
      varying vec2 vP;
      void main(){
        float r = length(vP);
        float a = 0.12 * (1.0 - r / ${RANGE.toFixed(1)});
        vec3 col = uBeam;
        for (int i = 0; i < 5; i++) {
          float p = uPulse[i].y * (1.0 - smoothstep(0.0, 2.4, abs(r - uPulse[i].x)));
          col = mix(col, uGreen, clamp(p * 1.5, 0.0, 1.0)); a = max(a, p);
          float e = uEcho[i].y * (1.0 - smoothstep(0.0, 1.8, abs(r - uEcho[i].x)));
          col = mix(col, uEmber, clamp(e * 1.5, 0.0, 1.0)); a = max(a, e);
        }
        gl_FragColor = vec4(col, a);
      }`,
  });
}

// soft rounded rectangle, used for contact shadows and the warning footprint
function blobTexture() {
  const c = document.createElement("canvas"); c.width = 128; c.height = 256;
  const g = c.getContext("2d");
  g.filter = "blur(12px)"; g.fillStyle = "#fff";
  g.beginPath(); g.roundRect(24, 22, 80, 212, 22); g.fill();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
function glowTexture() {
  const c = document.createElement("canvas"); c.width = c.height = 64;
  const g = c.getContext("2d");
  const r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(0.3, "rgba(255,255,255,.5)"); r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Dark asphalt: fine grain plus a few sealed cracks ("tar snakes"), so the road visibly moves.
// The tile repeats every 300 cm, so everything drawn near an edge is drawn again on the other side.
function asphaltTexture(renderer) {
  const N = 512, c = document.createElement("canvas"); c.width = c.height = N;
  const g = c.getContext("2d");
  g.fillStyle = PALETTE.asphalt; g.fillRect(0, 0, N, N);
  const img = g.getImageData(0, 0, N, N), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const n = (Math.random() - 0.5) * 12; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  g.putImageData(img, 0, 0);
  for (let i = 0; i < 900; i++) {
    g.fillStyle = `rgba(255,255,255,${0.025 + Math.random() * 0.05})`;
    g.fillRect(Math.random() * N, Math.random() * N, 1 + Math.random() * 2, 1 + Math.random() * 2);
  }
  const wrapped = draw => { for (const ox of [-N, 0, N]) for (const oy of [-N, 0, N]) { g.save(); g.translate(ox, oy); draw(); g.restore(); } };
  for (let k = 0; k < 4; k++) {
    const x0 = Math.random() * N, y0 = Math.random() * N, len = 120 + Math.random() * 220, ang = (Math.random() - 0.5) * 1.2;
    wrapped(() => {
      g.strokeStyle = "rgba(4,4,5,.55)"; g.lineWidth = 2 + Math.random() * 1.5; g.lineCap = "round";
      g.beginPath(); g.moveTo(x0, y0);
      for (let s = 1; s <= 8; s++) {
        const f = s / 8;
        g.lineTo(x0 + Math.cos(ang) * len * f + (Math.random() - 0.5) * 18, y0 + Math.sin(ang) * len * f + (Math.random() - 0.5) * 18);
      }
      g.stroke();
    });
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return t;
}

// US road signs (MUTCD shapes and colours), drawn on a canvas
function signTexture(kind, value) {
  const c = document.createElement("canvas");
  const g = c.getContext("2d");
  const font = (w, px) => `${w} ${px}px Geist, "Helvetica Neue", Arial, sans-serif`;
  if (kind === "speed") {            // R2-1: white rectangle, black border and text
    c.width = 120; c.height = 150;
    g.fillStyle = "#f4f4f0"; g.beginPath(); g.roundRect(0, 0, 120, 150, 10); g.fill();
    g.strokeStyle = "#111"; g.lineWidth = 5; g.beginPath(); g.roundRect(7, 7, 106, 136, 7); g.stroke();
    g.fillStyle = "#111"; g.textAlign = "center";
    g.font = font(700, 21); g.fillText("SPEED", 60, 38); g.fillText("LIMIT", 60, 62);
    g.font = font(700, 62); g.fillText(String(value), 60, 126);
  } else if (kind === "mile") {      // D10-1: green, white border, MILE over the number
    c.width = 60; c.height = 140;
    g.fillStyle = "#1f6b3a"; g.beginPath(); g.roundRect(0, 0, 60, 140, 6); g.fill();
    g.strokeStyle = "#f4f4f0"; g.lineWidth = 3; g.beginPath(); g.roundRect(4, 4, 52, 132, 4); g.stroke();
    g.fillStyle = "#f4f4f0"; g.textAlign = "center";
    g.font = font(700, 15); g.fillText("MILE", 30, 32);
    g.font = font(700, String(value).length > 2 ? 26 : 34); g.fillText(String(value), 30, 82 + (String(value).length > 2 ? 0 : 6));
  } else {                           // W1-2: yellow diamond, black border, curve arrow
    c.width = c.height = 150;
    g.translate(75, 75); g.rotate(Math.PI / 4);
    g.fillStyle = "#f2c230"; g.beginPath(); g.roundRect(-50, -50, 100, 100, 8); g.fill();
    g.strokeStyle = "#111"; g.lineWidth = 4; g.beginPath(); g.roundRect(-44, -44, 88, 88, 5); g.stroke();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.strokeStyle = "#111"; g.lineWidth = 11; g.lineCap = "butt";
    g.beginPath(); g.moveTo(66, 118); g.bezierCurveTo(66, 82, 96, 76, 96, 54); g.stroke();
    g.fillStyle = "#111"; g.beginPath(); g.moveTo(96, 30); g.lineTo(113, 58); g.lineTo(79, 58); g.closePath(); g.fill();
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return { tex: t, aspect: c.width / c.height };
}

// Scale the model to CAR_LEN and move its origin to the middle of the rear bumper, on the ground,
// so a car's position.z is exactly where its rear is. Returns the fitted size in cm.
function fitModel(root) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const k = CAR_LEN / size.z;
  root.scale.multiplyScalar(k);
  root.updateMatrixWorld(true);
  box.setFromObject(root);
  root.position.x -= (box.min.x + box.max.x) / 2;
  root.position.y -= box.min.y;
  root.position.z -= box.min.z;
  return { w: size.x * k, h: size.y * k, l: CAR_LEN };
}

export async function createSensorView3D(host, statusEl, beforeMount) {
  // ---------- renderer (throws without WebGL: the caller then keeps the flat view) ----------
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const canvas = renderer.domElement;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Live 3D view of the defender's ultrasonic sensor: measured vehicle, warning zone and the hazard claimed by the last warning");

  const gltf = await new GLTFLoader().loadAsync(MODEL);
  const source = gltf.scene;
  const dims = fitModel(source);

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const tracker = new DistanceTracker();
  const s = {
    thr: 100, target: null, shown: null, vel: 0,
    speed: 0, travel: 0,
    x: 0, vx: 0,                        // the measured vehicle's lateral position (it settles in our lane)
    lastSampleAt: 0, claim: null, pulses: [], lastPing: 0, echoFlash: 0,
    flash: null, liveState: "", W: 0, H: 0, running: true,
    pal: PALETTE, accent: "#ff682c", green: "#1d8048",
  };

  // ---------- scene and light ----------
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  const camera = new THREE.PerspectiveCamera(30, 1, 10, 4000);
  const CAM = { y: 380, z: -560 };
  camera.position.set(0, CAM.y, CAM.z);

  const hemi = new THREE.HemisphereLight(0xffffff, 0xbdb9b0, 1.2);
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(170, 520, -140);
  sun.target.position.set(0, 0, 90);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 4;
  sun.shadow.bias = -0.0004;
  Object.assign(sun.shadow.camera, { left: -280, right: 280, top: 420, bottom: -320, near: 50, far: 1500 });
  scene.add(hemi, sun, sun.target);

  // ---------- road: a dark three-lane road. Unlit, so the colours stay exactly as set ----------
  const basic = (color, extra = {}) => new THREE.MeshBasicMaterial({ color, toneMapped: false, ...extra });
  const mats = {
    bg: basic(PALETTE.bg), white: basic(PALETTE.white),
    tick: basic(PALETTE.tick), thr: basic(PALETTE.ink), groove: basic(0xffffff, { transparent: true, opacity: 0.07, depthWrite: false }),
  };
  const addFlat = (w, l, x, z, mat, y = 0, parent = scene) => { const m = new THREE.Mesh(flat(w, l), mat); m.position.set(x, y, z); parent.add(m); return m; };
  addFlat(8000, 8000, 0, 1500, mats.bg, -0.3);                       // verge and horizon, lost in the dark
  const ROAD_W = SHOULDER * 2, ROAD_X = 0;
  const asphalt = asphaltTexture(renderer);
  asphalt.repeat.set(ROAD_W / 300, 3000 / 300);
  addFlat(ROAD_W, 3000, ROAD_X, 1100, basic(0xffffff, { map: asphalt }));
  for (const x of [-EDGE, EDGE]) addFlat(4.4, 3000, x, 1100, mats.white, 0.05);   // solid white edge lines
  // moving parts repeat every SCROLL cm, so shifting this group by (travel mod SCROLL) scrolls them seamlessly
  const SCROLL = DASH + DASH_GAP;
  const scroll = new THREE.Group(); scene.add(scroll);
  for (const x of [-LANE, LANE]) for (let z = -300; z < 2500; z += SCROLL) addFlat(3.6, DASH, x, z + DASH / 2, mats.white, 0.06, scroll);   // lane dashes
  const GROOVE = 8;                                                  // shoulder rumble strips, one groove every 8 cm
  const grooves = new THREE.InstancedMesh(flat(10, 2.6), mats.groove, 2 * Math.ceil(2800 / GROOVE));
  { const m = new THREE.Matrix4(); let i = 0; for (const x of [-(EDGE + 10), EDGE + 10]) for (let z = -300; z < 2500; z += GROOVE) grooves.setMatrixAt(i++, m.makeTranslation(x, 0.04, z)); }
  scroll.add(grooves);
  // shadows land on a see-through layer laid over the unlit road
  const catcher = new THREE.Mesh(flat(ROAD_W + 80, 1500), new THREE.ShadowMaterial({ opacity: PALETTE.shadow }));
  catcher.position.set(ROAD_X, 0.1, 320); catcher.receiveShadow = true; scene.add(catcher);

  // roadside signs drive past and come round again; the mile markers count up as they do
  const postMat = new THREE.MeshStandardMaterial({ color: 0x8d9096, metalness: 0.6, roughness: 0.4 });
  const backMat = new THREE.MeshStandardMaterial({ color: 0x7c7f84, metalness: 0.5, roughness: 0.5 });
  const SIGN_SPAN = 2600;
  let mile = 41;
  function makeSign(kind, x, z, value) {
    const grp = new THREE.Group();
    const H = { speed: 26, mile: 17, curve: 30 }[kind];
    const tx = signTexture(kind, value);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(H * tx.aspect, H), basic(0xffffff, { map: tx.tex, transparent: true }));
    panel.rotation.y = Math.PI;                                      // face back towards the camera (and the traffic)
    const bottom = kind === "mile" ? 16 : 40;
    panel.position.y = bottom + H / 2;
    const back = new THREE.Mesh(new THREE.PlaneGeometry(H * tx.aspect * 0.98, H * 0.98), backMat);
    back.position.set(0, panel.position.y, 0.4);
    const post = new THREE.Mesh(new THREE.BoxGeometry(1.6, bottom + H * 0.7, 1.6), postMat);
    post.position.set(0, (bottom + H * 0.7) / 2, 0.9); post.castShadow = true;
    grp.add(panel, back, post); grp.position.set(x, 0, z);
    scene.add(grp);
    return { grp, panel, kind, tx };
  }
  // signs stand just off the right shoulder
  const signs = [
    makeSign("speed", -(SHOULDER + 14), 220, 45),
    makeSign("mile", -(SHOULDER + 10), 760, mile++),
    makeSign("curve", -(SHOULDER + 16), 1280),
    makeSign("mile", -(SHOULDER + 10), 1820, mile++),
    makeSign("speed", -(SHOULDER + 14), 2340, 45),
  ];

  // warning zone, threshold line and distance ticks
  const zone = new THREE.Mesh(flat(1, 1), fadeMaterial(0.08, 0.025)); zone.position.y = 0.15; scene.add(zone);
  const thrGroup = new THREE.Group(); scene.add(thrGroup);
  for (let x = -LANE + 4; x < LANE - 8; x += 12) { const d = new THREE.Mesh(flat(7, 2.2), mats.thr); d.position.set(x + 3.5, 0.3, 0); thrGroup.add(d); }
  const thrTick = new THREE.Mesh(flat(12, 2.2), mats.thr); thrTick.position.set(RIGHT * (LANE + 10), 0.3, 0); thrGroup.add(thrTick);
  const ticks = [];
  for (let d = 50; d <= RANGE; d += 50) { const t = new THREE.Mesh(flat(12, 1.4), mats.tick); t.position.set(RIGHT * (LANE + 10), 0.2, d); scene.add(t); ticks.push({ d, mesh: t }); }

  // beam fan (CircleGeometry lies in xy; after rotateX(-90°) the angle -90° points down +z)
  const beamGeo = new THREE.CircleGeometry(RANGE, 64, -Math.PI / 2 - BEAM, 2 * BEAM);
  beamGeo.rotateX(-Math.PI / 2);
  const beamMat = beamMaterial();
  const beam = new THREE.Mesh(beamGeo, beamMat); beam.position.y = 0.4; scene.add(beam);
  const edgeMat = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.18, toneMapped: false });
  for (const a of [-BEAM, BEAM]) {
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0.5, 0), new THREE.Vector3(Math.sin(a) * RANGE, 0.5, Math.cos(a) * RANGE)]), edgeMat));
  }

  // ---------- vehicles ----------
  const blob = blobTexture(), glow = glowTexture();
  let stopY = dims.h * 0.6;                                          // height of the model's stop-light bar
  source.updateMatrixWorld(true);
  source.traverse(o => { if (o.isMesh && o.material.name === "stop light") stopY = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()).y; });
  // a copy of the model with its own materials, a contact shadow and four turn-signal lamps
  function makeCar() {
    const root = source.clone(true);
    const byName = {};
    root.traverse(o => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.material = o.material.clone();
      (byName[o.material.name] ||= []).push(o.material);
    });
    const car = new THREE.Group(); car.add(root);
    const contact = new THREE.Mesh(flat(dims.w * 1.25, dims.l * 1.08), new THREE.MeshBasicMaterial({ map: blob, color: 0x000000, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false }));
    contact.position.set(0, 0.2, dims.l / 2); car.add(contact);
    const lamp = () => new THREE.SpriteMaterial({ map: glow, color: 0xffa31a, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const blink = { L: lamp(), R: lamp() };                       // facing +z, a car's left side is +x
    for (const [key, sx] of [["L", 1], ["R", -1]]) {
      for (const [z, y] of [[-1.5, stopY], [dims.l + 1.5, dims.h * 0.42]]) {
        const sp = new THREE.Sprite(blink[key]); sp.scale.set(10, 10, 1); sp.position.set(sx * dims.w * 0.47, y, z); car.add(sp);
      }
    }
    car.visible = false; scene.add(car);
    return { car, root, byName, contact, blink };
  }
  function setPaint(v, color) {
    // the model's steel finish has a white sheen and doubled specular that would wash any colour out
    // to white; real paint is a coloured base under a glossy clear coat
    for (const m of v.byName["body"] || []) {
      m.color.set(color); m.metalness = 0.35; m.roughness = 0.42;
      m.sheen = 0; m.specularIntensity = 0.5; m.specularColor?.set(0xffffff);
      m.clearcoat = 1; m.clearcoatRoughness = 0.12;
    }
    v.paint = color;
  }
  // dir +1: signalling a move towards +x (its left); -1: towards -x (its right); 0: off. About 80 flashes a minute.
  function signal(v, dir, now) {
    const on = dir !== 0 && now % 750 < 420;
    v.blink.L.opacity = on && dir > 0 ? 1 : 0;
    v.blink.R.opacity = on && dir < 0 ? 1 : 0;
  }
  // place a car on the road, pointing where it is heading (road speed forward, lane change sideways)
  function pose(v, x, z, vx, vel, phase, now, ride) {
    v.car.position.set(x + Math.sin(now / 2300 + phase) * 1.1 * ride, Math.sin(now / 170 + phase) * 0.22 * ride, z);
    v.car.rotation.y = clamp(Math.atan2(vx, Math.max(40, Math.max(s.speed, 120) + vel)), -0.38, 0.38);
  }

  const ego = makeCar(), obj = makeCar(), gone = makeCar();
  ego.car.visible = true;
  ego.car.position.z = -dims.l - 1;               // front bumper on the sensor line
  const stopMats = m => m.byName["stop light"] || [];
  const bodyMats = m => m.byName["body"] || [];
  for (const m of stopMats(ego)) m.emissiveIntensity = 0.35;   // the defender's own lights stay dim
  // the vehicle that was being measured, while it leaves
  const lv = { on: false, z: 0, x: 0, vx: 0, vel: 0, goal: 0, mode: "ahead" };
  // background traffic in the neighbouring lanes: it overtakes us or we overtake it. It only moves into
  // our lane beyond the sensor's reach and while the sensor sees nothing, so the scene never shows a
  // car inside the beam that the sensor missed.
  const amb = [0, 1, 2].map(() => ({ v: makeCar(), on: false, z: 0, x: 0, vx: 0, vel: 0, lane: 0, goal: 0,
    merge: false, sigAt: 0, phase: Math.random() * 6 }));
  let nextSpawn = 0;

  // warning footprint under the measured vehicle and a glow behind its stop light when braking
  const footprint = new THREE.Mesh(flat(dims.w * 1.7, dims.l * 1.22), new THREE.MeshBasicMaterial({ map: blob, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
  footprint.position.set(0, 0.25, dims.l / 2); obj.car.add(footprint);
  const brake = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color: 0xff2a1a, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
  brake.scale.set(dims.w * 1.5, dims.h * 0.5, 1); brake.position.set(0, stopY, -2); obj.car.add(brake);

  // ghost: the claimed hazard as a smooth see-through silhouette. Pass 1 writes only depth, so
  // pass 2 colours just the surface nearest the camera: no inner parts or wheels showing through.
  // Faces turned away from the camera are brighter (a rim), so it still reads as a 3D vehicle.
  const ghost = new THREE.Group();
  const ghostRoot = source.clone(true);
  const ghostDepth = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true, depthWrite: true });
  const ghostFill = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, toneMapped: false, side: THREE.DoubleSide,
    uniforms: { uColor: { value: new THREE.Color() }, uOpacity: { value: 1 } },
    vertexShader: `varying vec3 vN; varying vec3 vV;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalize(normalMatrix * normal); vV = -mv.xyz; gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; uniform float uOpacity; varying vec3 vN; varying vec3 vV;
      void main(){ float f = 1.0 - abs(dot(normalize(vN), normalize(vV))); float a = 0.16 + 0.55 * f * f;
        gl_FragColor = vec4(uColor, a * uOpacity); }`,
  });
  const ghostMeshes = [];
  ghostRoot.traverse(o => { if (o.isMesh) ghostMeshes.push(o); });   // collect first: we add children below
  ghostMeshes.forEach(o => {
    o.material = ghostDepth; o.castShadow = false; o.renderOrder = 2;
    const fill = new THREE.Mesh(o.geometry, ghostFill);
    fill.renderOrder = 3; o.add(fill);
  });
  ghost.add(ghostRoot); ghost.visible = false; scene.add(ghost);

  // the sensor on the defender's front bumper
  const sensorMat = new THREE.MeshBasicMaterial({ toneMapped: false });
  const sensor = new THREE.Mesh(new THREE.SphereGeometry(2.4, 16, 12), sensorMat);
  sensor.position.set(0, dims.h * 0.32, 1); scene.add(sensor);
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, transparent: true, depthWrite: false, toneMapped: false }));
  halo.scale.set(24, 24, 1); halo.position.copy(sensor.position); scene.add(halo);

  // ---------- HTML overlay: labels stay crisp and use the page font ----------
  const layer = document.createElement("div"); layer.className = "sv-layer";
  const mk = cls => { const e = document.createElement("div"); e.className = cls; layer.appendChild(e); return e; };
  const flashEl = mk("sv-flash");
  const tickEls = ticks.map(t => { const e = mk("sv-tick"); e.textContent = t.d; return e; });
  const thrLabel = mk("sv-tick sv-thr");
  const chipMain = mk("sv-chip"), chipClaim = mk("sv-chip");
  for (const c of [chipMain, chipClaim]) c.innerHTML = "<b><i></i><span></span></b><small></small>";

  // ---------- colours (the dashboard has a single theme; accents come from the page) ----------
  {
    const p = PALETTE;
    s.accent = cssVar("--ember") || "#ff682c";
    s.green = cssVar("--green") || "#1d8048";
    scene.background = new THREE.Color(p.bg);
    scene.fog = new THREE.Fog(p.bg, 960, 1450);                      // the road fades into the night past the range
    edgeMat.color.set(p.beam);
    beamMat.uniforms.uBeam.value.set(p.beam);
    beamMat.uniforms.uGreen.value.set(s.green);
    beamMat.uniforms.uEmber.value.set(s.accent);
    halo.material.color.set(s.green);
    footprint.material.color.set(s.accent);
    scene.environmentIntensity = 0.8;
    hemi.intensity = 1.2;
  }

  // ---------- camera fit: the whole range near the top, the defender at the bottom ----------
  function resize() {
    const r = host.getBoundingClientRect();
    s.W = Math.max(280, r.width); s.H = Math.max(300, r.height);
    renderer.setSize(s.W, s.H, false);
    canvas.style.width = `${s.W}px`; canvas.style.height = `${s.H}px`;
    camera.aspect = s.W / s.H;
    const ang = (y, z) => Math.atan2(y - CAM.y, z - CAM.z);
    const aTop = ang(0, RANGE + 30), aBot = ang(0, -dims.l - 12);
    const padTop = 0.15, padBot = 0.04;
    let vfov = (aTop - aBot) / (1 - padTop - padBot);
    let centre = aBot - padBot * vfov + vfov / 2;
    // narrow panels: the lane and its scale must fit the width; the scene is then centred
    const dir = new THREE.Vector3(0, Math.sin(centre), Math.cos(centre));
    const depth0 = new THREE.Vector3(0, -CAM.y, -CAM.z).dot(dir);
    const needTan = (LANE + (s.W < 520 ? 50 : 78)) / depth0 / camera.aspect;
    if (needTan > Math.tan(vfov / 2)) { vfov = 2 * Math.atan(needTan); centre = (aTop + aBot) / 2; }
    camera.fov = THREE.MathUtils.radToDeg(vfov);
    camera.lookAt(0, CAM.y + Math.sin(centre) * 100, CAM.z + Math.cos(centre) * 100);
    camera.updateProjectionMatrix();
    thrLabel.textContent = s.W < 520 ? `${Math.round(s.thr)} cm` : `Threshold ${Math.round(s.thr)} cm`;
  }
  const ro = new ResizeObserver(resize);

  // ---------- helpers ----------
  const v = new THREE.Vector3();
  function project(x, y, z) { v.set(x, y, z).project(camera); return [(v.x + 1) / 2 * s.W, (1 - v.y) / 2 * s.H]; }
  function place(el, x, y, anchor = "bottom") {
    const w = el.offsetWidth, h = el.offsetHeight;
    // "bottom": centred above the point; "right": ends at the point; "left-mid": starts at it, centred vertically
    let bx = anchor === "right" ? x - w : anchor === "left-mid" ? x : x - w / 2;
    let by = anchor === "left-mid" ? y - h / 2 : y - h;
    bx = clamp(bx, 8, s.W - w - 8); by = clamp(by, 56, s.H - h - 8);
    el.style.transform = `translate(${Math.round(bx)}px, ${Math.round(by)}px)`;
  }
  function setChip(el, title, sub, color, dot) {
    const key = `${title}|${sub}|${color}|${dot}`;
    if (el._key === key) return;
    el._key = key;
    el.querySelector("span").textContent = title;
    el.querySelector("small").textContent = sub;
    el.querySelector("b").style.color = color || "";
    const i = el.querySelector("i");
    i.style.display = dot ? "" : "none"; i.style.background = dot || "";
  }
  function setThreshold(t) {
    s.thr = Number(t) || 100;
    const thr = clamp(s.thr, 10, RANGE);
    zone.scale.set(2 * (LANE - 4), 1, thr); zone.position.z = thr / 2;
    thrGroup.position.z = thr;
    thrLabel.textContent = s.W < 520 ? `${Math.round(s.thr)} cm` : `Threshold ${Math.round(s.thr)} cm`;
  }

  // ---------- frame ----------
  let lastT = performance.now(), raf = 0;
  const accent = new THREE.Color();
  function frame(now) {
    if (!s.running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
    updateLive(now);
    if (!host.offsetParent || document.hidden) return;

    // the road moves while readings arrive, and eases to a stop when they don't
    const live = now - s.lastSampleAt < 1500;
    s.speed += ((live && !reduced ? SPEED : 0) - s.speed) * (1 - Math.exp(-dt * 1.6));
    s.travel += s.speed * dt;
    scroll.position.z = -(s.travel % SCROLL);
    asphalt.offset.y = -s.travel / 300;
    for (const sg of signs) {
      sg.grp.position.z -= s.speed * dt;
      if (sg.grp.position.z < -320) {
        sg.grp.position.z += SIGN_SPAN;
        if (sg.kind === "mile") { const tx = signTexture("mile", mile++); sg.panel.material.map.dispose(); sg.panel.material.map = tx.tex; }
      }
    }

    // ---------- traffic ----------
    // Tracked distance → the measured vehicle, always in our lane, never swerving in:
    //  - first seen: it comes out of the dark ahead and settles at the measured distance (or, if a car
    //    from the next lane has just moved in ahead of us, that car is the one we are now measuring);
    //  - the reading changes: the same vehicle glides to the new distance;
    //  - echo lost: with nothing in front any more, it signals and moves out, then drops back past us
    //    or speeds away, or simply pulls away ahead.
    const ride = s.speed / SPEED;
    const laneBusy = (sd, z0, z1) => amb.some(a => a.on && a.lane === sd && a.z > z0 - 160 && a.z < z1 + 160)
      || (lv.on && Math.sign(lv.goal) === sd && lv.z > z0 - 160 && lv.z < z1 + 160);
    const freeSide = (z0, z1) => {
      const order = Math.random() < 0.5 ? [-1, 1] : [1, -1];
      return order.find(sd => !laneBusy(sd, z0, z1)) || 0;
    };
    const release = () => {
      if (s.shown === null) return;
      setPaint(gone, obj.paint);
      let mode = "ahead", goal = 0;
      if (s.shown < NEAR && !reduced) {
        const sd = freeSide(-dims.l - 400, s.shown + 200);
        if (sd) { goal = sd * SIDE_C; mode = Math.random() < 0.6 ? "drop" : "speed"; }
      }
      Object.assign(lv, { on: true, z: s.shown, x: s.x, vx: s.vx, vel: Math.max(s.vel, 0), goal, mode,
        dropTo: -(70 + Math.random() * 60) });
      s.shown = null;
    };
    const acquire = d => {
      // a car that moved into our lane ahead becomes the measured one; one already out of sight up
      // the road just leaves, so the measured car does not spend seconds driving back into view
      for (const a of amb) if (a.on && a.lane === 0 && a.z > FAR) { a.on = false; a.sigAt = 0; }
      const ahead = amb.filter(a => a.on && a.lane === 0 && a.z > 0).sort((p, q) => p.z - q.z)[0];
      if (ahead) {
        setPaint(obj, ahead.v.paint);
        Object.assign(s, { shown: ahead.z, vel: ahead.vel, x: ahead.x, vx: ahead.vx });
        ahead.on = false;
        return;
      }
      setPaint(obj, paint());
      s.x = 0; s.vx = 0; s.shown = Math.max(FAR, d); s.vel = 0;
    };
    if (s.target !== null) {
      if (s.shown === null) acquire(s.target);
      const w = 6;
      s.vel = clamp(s.vel + (w * w * (s.target - s.shown) - 2 * w * s.vel) * dt, -MAXV, MAXV);
      s.shown += s.vel * dt;
      const wx = 3.6;
      s.vx += (wx * wx * (0 - s.x) - 2 * wx * s.vx) * dt;
      s.x += s.vx * dt;
    } else release();

    if (lv.on) {
      const wx = 3.6;
      lv.vx += (wx * wx * (lv.goal - lv.x) - 2 * wx * lv.vx) * dt;
      lv.x += lv.vx * dt;
      const across = lv.goal === 0 || Math.abs(lv.x - lv.goal) < SIDE_C * 0.35;
      if (lv.mode === "drop") lv.vel += ((across ? lv.dropTo : 0) - lv.vel) * (1 - Math.exp(-dt * 1.4));   // we overtake it
      else lv.vel = across ? Math.min(MAXV * 1.2, lv.vel + 260 * dt) : lv.vel * Math.exp(-dt * 3);         // it speeds away
      lv.z += lv.vel * dt;
      if (lv.z > FAR || lv.z < -dims.l - 420) lv.on = false;
    }

    // background traffic: one car per neighbouring lane at most, spawned out of sight, every few seconds
    if (!reduced && live && s.speed > SPEED * 0.5 && now > nextSpawn) {
      nextSpawn = now + AMB_GAP[0] + Math.random() * (AMB_GAP[1] - AMB_GAP[0]);
      const a = amb.find(c => !c.on);
      const overtaker = Math.random() < 0.6;
      const z = overtaker ? -dims.l - 360 : FAR + 40;
      const sd = a && [-1, 1].sort(() => Math.random() - 0.5).find(k => !amb.some(c => c.on && c.lane === k) && !laneBusy(k, z - 100, z + 100));
      if (a && sd) {
        setPaint(a.v, paint());
        Object.assign(a, { on: true, z, x: sd * SIDE_C, vx: 0, lane: sd, goal: sd * SIDE_C, sigAt: 0,
          vel: overtaker ? 45 + Math.random() * 40 : -(30 + Math.random() * 40),
          merge: overtaker && Math.random() < 0.5 });
      }
    }
    // An overtaker may move into our lane, but only once it is past the sensor's reach and only while
    // the sensor sees nothing in front: it signals first, then changes lanes and pulls away.
    const quiet = s.target === null && s.shown === null && !lv.on;
    for (const a of amb) {
      if (!a.on) continue;
      // signal from just short of the beam's end, so the car is fully across only beyond the sensor's reach
      if (a.merge && !a.sigAt && a.lane !== 0 && quiet && a.z > RANGE - 70 && !amb.some(c => c.on && c !== a && (c.lane === 0 || c.sigAt))) a.sigAt = now;
      if (a.sigAt && a.lane !== 0) {
        if (!quiet) { a.sigAt = 0; a.merge = false; }                    // something showed up in front: stay put
        else if (now - a.sigAt > 900) { a.lane = 0; a.goal = 0; }
      }
      const wx = 2.8;                                                    // an unhurried lane change
      a.vx += (wx * wx * (a.goal - a.x) - 2 * wx * a.vx) * dt;
      a.x += a.vx * dt;
      if (a.lane === 0) a.vel = Math.min(a.vel + 30 * dt, 110);          // settle in and pull away
      a.z += a.vel * dt;
      if (a.z > FAR + (a.lane === 0 ? 220 : 60) || a.z < -dims.l - 420) { a.on = false; a.sigAt = 0; }
    }

    s.echoFlash *= Math.exp(-dt * 6);
    const inside = s.target !== null && s.shown !== null && s.shown <= s.thr;
    accent.set(s.accent);

    // draw: everyone rides the road with a slight suspension bob and lane drift
    ego.car.position.set(Math.sin(now / 1900) * 0.9 * ride, Math.sin(now / 160) * 0.22 * ride, -dims.l - 1);
    obj.car.visible = s.shown !== null && s.shown <= FAR + 80;
    if (obj.car.visible) {
      pose(obj, s.x, s.shown, s.vx, s.vel, 1.3, now, ride);
      signal(obj, Math.abs(s.x) > 6 ? -Math.sign(s.x) : 0, now);       // still finishing a lane change into ours
      for (const m of bodyMats(obj)) { m.emissive.copy(accent); m.emissiveIntensity = s.echoFlash * 0.25; }
      for (const m of stopMats(obj)) m.emissiveIntensity = inside ? 1.6 : 0.45;
      footprint.material.opacity = inside ? 0.32 : 0;
      brake.material.opacity = inside ? 0.6 : 0;
    }
    gone.car.visible = lv.on;
    if (lv.on) {
      pose(gone, lv.x, lv.z, lv.vx, lv.vel, 2.1, now, ride);
      signal(gone, Math.abs(lv.goal - lv.x) > 6 ? Math.sign(lv.goal - lv.x) : 0, now);
      for (const m of stopMats(gone)) m.emissiveIntensity = lv.mode === "drop" && lv.vel < -20 ? 1.2 : 0.45;
    }
    for (const a of amb) {
      a.v.car.visible = a.on;
      if (!a.on) continue;
      pose(a.v, a.x, a.z, a.vx, a.vel, a.phase, now, ride);
      signal(a.v, a.sigAt && Math.abs(a.x) > 6 ? -Math.sign(a.x) : 0, now);
    }

    // warning zone and threshold colour
    const zu = zone.material.uniforms;
    zu.uColor.value.set(inside ? s.accent : s.pal.beam);
    zu.uA0.value = inside ? 0.3 : 0.08; zu.uA1.value = inside ? 0.08 : 0.025;
    mats.thr.color.set(inside ? s.accent : s.pal.ink);

    // claimed hazard
    const claimAge = s.claim ? (now - s.claim.at) / 1000 : Infinity;
    const claimAlpha = claimAge < 6 ? 1 : claimAge < 8 ? 1 - (claimAge - 6) / 2 : 0;
    const claimColor = s.claim && !s.claim.accepted ? s.green : s.accent;
    ghost.visible = !!s.claim && claimAlpha > 0 && s.claim.d <= RANGE + 40;
    if (ghost.visible) {
      ghost.position.z = s.claim.d;
      ghostFill.uniforms.uColor.value.set(claimColor);
      ghostFill.uniforms.uOpacity.value = claimAlpha;
    }

    // sonar pulses out to the vehicle, echoes back to the sensor
    const pu = beamMat.uniforms.uPulse.value, eu = beamMat.uniforms.uEcho.value;
    pu.forEach(p => p.set(-10, 0)); eu.forEach(p => p.set(-10, 0));
    if (!reduced) {
      if (live && now - s.lastPing > PING_MS) { s.lastPing = now; s.pulses.push({ t0: now, hit: false }); }
      const stop = s.target === null || s.shown === null ? RANGE : clamp(s.shown, 0, RANGE);
      s.pulses = s.pulses.filter(pl => now - pl.t0 < PULSE_MS * 2.2).slice(-5);
      s.pulses.forEach((pl, i) => {
        const k = (now - pl.t0) / PULSE_MS;
        if (k <= 1 && !pl.hit) {
          const r = k * RANGE;
          if (r >= stop && s.target !== null && s.shown <= RANGE) { pl.hit = true; pl.tHit = now; s.echoFlash = 1; }
          else pu[i].set(r, 0.75 * (1 - k * 0.75));
        }
        if (pl.hit) {
          const ke = (now - pl.tHit) / (PULSE_MS * stop / RANGE || 1);
          if (ke <= 1) eu[i].set(stop * (1 - ke), 0.55 * (1 - ke));
        }
      });
    }
    const beat = reduced ? 0.6 : 0.5 + 0.5 * Math.sin(now / 160);
    halo.material.opacity = live ? 0.4 * beat : 0;
    sensorMat.color.set(live ? s.green : s.pal.tick);

    renderer.render(scene, camera);

    // ---------- overlay ----------
    ticks.forEach((t, i) => {
      const hide = Math.abs(t.d - s.thr) < 22;
      tickEls[i].style.visibility = hide ? "hidden" : "";
      if (!hide) { const [x, y] = project(RIGHT * (LANE + 20), 0, t.d); place(tickEls[i], x, y, "left-mid"); }
    });
    { const [x, y] = project(RIGHT * (LANE + 20), 0, clamp(s.thr, 10, RANGE)); thrLabel.classList.toggle("hot", inside); place(thrLabel, x, y, "left-mid"); }
    if (s.target === null) {
      const [x, y] = project(0, 0, RANGE * 0.88);     // far up the road, clear of any claimed ghost
      setChip(chipMain, "No echo", `nothing within ${RANGE} cm`);
      place(chipMain, x, y + 13);
    } else if (s.shown > RANGE) {
      const [x, y] = project(0, 0, RANGE);
      setChip(chipMain, `${s.target.toFixed(1)} cm`, "beyond the drawn range");
      place(chipMain, x, y - 6);
    } else {
      const [x, y] = project(s.x, dims.h, s.shown + dims.l * 0.55);
      setChip(chipMain, `${s.target.toFixed(1)} cm`, inside ? "inside warning zone" : "measured", inside ? s.accent : null, inside ? s.accent : s.green);
      place(chipMain, x, y - 12);
    }
    chipClaim.style.display = ghost.visible ? "" : "none";
    if (ghost.visible) {
      chipClaim.style.opacity = claimAlpha;
      setChip(chipClaim, `Claimed ${Math.round(s.claim.d)} cm`, s.claim.accepted ? "warning confirmed" : "claim rejected", claimColor);
      if (s.W < 520) {
        // narrow: beside the lane, level with the defender, so it never covers either vehicle
        const [x, y] = project(-RIGHT * (LANE - 6), 0, -dims.l * 0.35);
        place(chipClaim, x - 8, y, "right");
      } else {
        const [x, y] = project(-RIGHT * dims.w * 0.6, dims.h * 0.4, s.claim.d);
        place(chipClaim, x - 14, y + 20, "right");
      }
    }
    if (s.flash) {
      const k = (now - s.flash.at) / 900;
      flashEl.style.opacity = k < 1 ? (1 - k).toFixed(3) : 0;
      if (k >= 1) s.flash = null;
    }
  }

  function updateLive(now) {
    if (!statusEl) return;
    const state = s.lastSampleAt && now - s.lastSampleAt < 1500 ? "live" : "idle";
    if (state === s.liveState) return;
    s.liveState = state;
    statusEl.classList.toggle("on", state === "live");
    statusEl.querySelector("span").textContent = state === "live" ? "Live · HC-SR04" : "No signal";
  }

  // ---------- mount: only now does the 3D view replace the flat one ----------
  if (beforeMount) beforeMount();
  host.replaceChildren(canvas, layer);
  ro.observe(host);
  resize();
  setThreshold(s.thr);
  raf = requestAnimationFrame(frame);

  return {
    setThreshold,
    setObstacle(d, direct = false) {
      s.target = direct ? tracker.set(d) : tracker.push(d);
      if (!direct) s.lastSampleAt = performance.now();
    },
    setTrail() {},
    setDecision(t, quiet = false) {
      if (!t) { s.claim = null; return; }
      if (t.thr_cm) setThreshold(t.thr_cm);
      const accepted = t.decision === "ACCEPT";
      s.claim = t.claim_cm !== null && t.claim_cm !== undefined ? { d: Number(t.claim_cm), accepted, at: performance.now() } : null;
      if (quiet) return;
      flashEl.style.setProperty("--flash", accepted ? s.accent : s.green);
      s.flash = { at: performance.now() };
    },
    destroy() { s.running = false; cancelAnimationFrame(raf); ro.disconnect(); renderer.dispose(); },
  };
}
