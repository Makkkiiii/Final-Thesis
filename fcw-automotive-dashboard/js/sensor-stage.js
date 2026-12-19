// Picks the live sensor view. The flat canvas view (sensor-view.js) draws at once; the 3D view
// (sensor-view-3d.js: three.js and the car model) loads behind it and takes over when it is
// ready. If WebGL or the model is unavailable, the flat view simply stays.
// Add ?flat to the address to force the flat view.

import { createSensorView } from "./sensor-view.js";

export function createSensorStage(host, statusEl) {
  let view = createSensorView(host, statusEl);
  const last = { thr: null, decision: null, sample: undefined };

  if (!new URLSearchParams(location.search).has("flat")) {
    import("./sensor-view-3d.js")
      .then(m => m.createSensorView3D(host, statusEl, () => view.destroy()))
      .then(v3 => {
        view = v3;
        if (last.thr !== null) view.setThreshold(last.thr);
        if (last.decision) view.setDecision(last.decision, true);
        if (last.sample !== undefined) view.setObstacle(last.sample, true);
      })
      .catch(err => console.warn("3D sensor view unavailable, using the flat view.", err));
  }

  return {
    setThreshold(t) { last.thr = t; view.setThreshold(t); },
    setObstacle(d, direct = false) { last.sample = d; view.setObstacle(d, direct); },
    setTrail() {},
    setDecision(t) { last.decision = t; view.setDecision(t); },
  };
}
