// Turns raw HC-SR04 readings into a steady object track for drawing.
// Ultrasonic sensors glitch: single readings drop out (no echo) or jump far away when the
// pulse bounces off something else (multipath). Drawing every raw reading makes the object
// leap back and forth, so a jump only counts once a few readings in a row agree on it,
// and the object is only dropped after several readings in a row with no echo.
// The raw values are untouched elsewhere: the Distance reading and the chart show them as-is.

const GATE = 30;     // cm: a change bigger than this must be confirmed
const CONFIRM = 3;   // readings in a row that must agree on a jump (≈0.3 s at 10 Hz)
const LOSE = 5;      // readings in a row without echo before the object is dropped

const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const spread = a => Math.max(...a) - Math.min(...a);

export class DistanceTracker {
  constructor() { this.reset(); }

  reset() {
    this.track = null;
    this.pending = [];
    this.recent = [];
    this.misses = 0;
  }

  // set directly: used when the firmware sends no sample stream, only one distance per warning
  set(d) {
    this.reset();
    this.track = d === null || d === undefined ? null : Number(d);
    if (this.track !== null) this.recent = [this.track];
    return this.track;
  }

  push(raw) {
    if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
      this.pending = [];
      if (++this.misses >= LOSE) this.track = null;
      return this.track;
    }
    const d = Number(raw);
    this.misses = 0;

    if (this.track !== null && Math.abs(d - this.track) <= GATE) {
      // median of the last three accepted readings: a stray echo close to the object is ignored too
      this.recent.push(d);
      if (this.recent.length > 3) this.recent.shift();
      this.track = median(this.recent);
      this.pending = [];
      return this.track;
    }
    // a new object, or a jump: wait until a few readings agree
    this.pending.push(d);
    if (this.pending.length > CONFIRM) this.pending.shift();
    if (this.pending.length === CONFIRM && spread(this.pending) <= GATE) {
      this.track = median(this.pending);
      this.recent = [...this.pending];
      this.pending = [];
    }
    return this.track;
  }
}
