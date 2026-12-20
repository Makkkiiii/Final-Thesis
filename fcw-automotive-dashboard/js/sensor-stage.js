// Picks the live sensor view. The 3D view (sensor-view-3d.js: three.js and the car model) loads
// first; the area stays empty until it is ready, so the flat view never flashes on page load.
// If WebGL or the model is unavailable, the flat canvas view (sensor-view.js) is used instead.
// Add ?flat to the address to force the flat view.

import { createSensorView } from "./sensor-view.js";

export function createSensorStage(host, statusEl) {
  let view = null;
  const last = { thr: null, decision: null, sample: undefined };

  // Replays the latest state into a view that has just been created.
  function adopt(v) {
    view = v;
    if (last.thr !== null) view.setThreshold(last.thr);
    if (last.decision) view.setDecision(last.decision, true);
    if (last.sample !== undefined) view.setObstacle(last.sample, true);
  }

  const useFlat = () => adopt(createSensorView(host, statusEl));

  if (new URLSearchParams(location.search).has("flat")) {
    useFlat();
  } else {
    import("./sensor-view-3d.js")
      .then(m => m.createSensorView3D(host, statusEl))
      .then(adopt)
      .catch(err => { console.warn("3D sensor view unavailable, using the flat view.", err); useFlat(); });
  }

  return {
    setThreshold(t) { last.thr = t; view?.setThreshold(t); },
    setObstacle(d, direct = false) { last.sample = d; view?.setObstacle(d, direct); },
    setTrail() {},
    setDecision(t) { last.decision = t; view?.setDecision(t); },
  };
}
