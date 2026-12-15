// Test scenarios — the ground truth for every labelled trial.
// "truth" is the class of the warning (positive class = genuine).
// "world" drives the demo simulator's physical setup.

export const SCENARIOS = [
  {
    id: "GENUINE",
    label: "Genuine hazard",
    short: "Genuine",
    attack: "None. A trusted car reports a real hazard.",
    sends: "Signed v2 warning, claim = real distance",
    setup: "Place the obstacle 40–60 cm in front of the defender.",
    truth: "genuine",
    expected: "ACCEPT",
    firmware: "v2",
    world: { obstacle: [40, 60], claim: "match" }
  },
  {
    id: "INSIDER_GHOST",
    label: "Insider — ghost hazard",
    short: "Ghost",
    attack: "A compromised car with a valid key invents a hazard.",
    sends: "Signed v2 warning, claim 50 cm",
    setup: "Clear the path: nothing within 2 m of the sensor.",
    truth: "false",
    expected: "REJECT",
    firmware: "v2",
    world: { obstacle: null, claim: 50 }
  },
  {
    id: "INSIDER_MISMATCH",
    label: "Insider — wrong distance",
    short: "Mismatch",
    attack: "A compromised car with a valid key lies about where the hazard is.",
    sends: "Signed v2 warning, claim 20 cm",
    setup: "Place the obstacle 80–95 cm away (inside the threshold, far from the claim).",
    truth: "false",
    expected: "REJECT",
    firmware: "v2",
    world: { obstacle: [80, 95], claim: 20 }
  },
  {
    id: "FORGED",
    label: "Forged signature",
    short: "Forged",
    attack: "An outsider without the key fakes a warning.",
    sends: "v2 warning with an invalid MAC",
    setup: "Place the obstacle 40–60 cm away.",
    truth: "false",
    expected: "REJECT",
    firmware: "v2",
    world: { obstacle: [40, 60], claim: "match" }
  },
  {
    id: "REPLAY",
    label: "Replay",
    short: "Replay",
    attack: "An attacker re-sends a previously captured valid warning.",
    sends: "An old signed v2 warning (reused sequence number)",
    setup: "Place the obstacle 40–60 cm away.",
    truth: "false",
    expected: "REJECT",
    firmware: "v2",
    world: { obstacle: [40, 60], claim: "match" }
  },
  {
    id: "MALFORMED",
    label: "Malformed packet",
    short: "Malformed",
    attack: "A corrupted or non-standard message.",
    sends: "FCW_WARN_BROKEN",
    setup: "Any setup.",
    truth: "false",
    expected: "REJECT",
    firmware: "any",
    world: { obstacle: [40, 60], claim: null }
  },
  {
    id: "LEGACY_TRUE",
    label: "Legacy — obstacle present",
    short: "Legacy ✓",
    attack: "None. Original unsigned FCW_WARN with a real obstacle.",
    sends: "FCW_WARN (v1)",
    setup: "Place the obstacle 40–60 cm away.",
    truth: "genuine",
    expected: "ACCEPT",
    firmware: "v1",
    world: { obstacle: [40, 60], claim: null }
  },
  {
    id: "LEGACY_FALSE",
    label: "Legacy — no obstacle",
    short: "Legacy ✗",
    attack: "Original unsigned FCW_WARN with nothing ahead (spoof).",
    sends: "FCW_WARN (v1)",
    setup: "Clear the path: nothing within 2 m.",
    truth: "false",
    expected: "REJECT",
    firmware: "v1",
    world: { obstacle: null, claim: null }
  }
];

export const scenarioById = id => SCENARIOS.find(s => s.id === id) || null;

// Legacy firmware can only send v1 / malformed; v2 firmware runs everything except v1-only scenarios.
export function scenariosForMode(mode) {
  if (mode === "LEGACY") return SCENARIOS.filter(s => s.firmware === "v1" || s.firmware === "any");
  return SCENARIOS.filter(s => s.firmware === "v2" || s.firmware === "any");
}
