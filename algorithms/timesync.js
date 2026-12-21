// Clock synchronisation between the host and each sensor.
//
// Each TIME_SYNC exchange gives (tSend, tRecv) on the host clock and deviceRx (device us)
// captured when the device processed the command. The best samples are those with the
// smallest round-trip time. We fit  device_us = a + b * host_us  with a linear regression
// over the min-RTT sample of each round, which yields offset (a) and drift (b-1, ppm).
// Device timestamps of IMU samples are then mapped to the host timeline with the inverse
// model, so both boots share one time axis.

export class ClockModel {
  constructor() {
    this.rounds = [];      // {host, dev, rtt} - best ping of each round
    this.current = [];     // pings of the current round
    this.a = 0;
    this.b = 1;
    this.valid = false;
    this.wrapBase = 0;     // device clock is u32 microseconds -> unwrap
    this.lastDev = null;
  }

  unwrap(dev32) {
    if (this.lastDev !== null && dev32 < this.lastDev && this.lastDev - dev32 > 2 ** 31) this.wrapBase += 2 ** 32;
    this.lastDev = dev32;
    return this.wrapBase + dev32;
  }

  /** host times in ms (performance.now()), device in us (u32). */
  addPing(tSendMs, tRecvMs, devUs32) {
    const dev = this.unwrap(devUs32);
    this.current.push({ host: ((tSendMs + tRecvMs) / 2) * 1000, dev, rtt: tRecvMs - tSendMs });
  }

  endRound() {
    if (!this.current.length) return;
    const best = this.current.reduce((m, p) => (p.rtt < m.rtt ? p : m));
    this.current = [];
    this.rounds.push(best);
    if (this.rounds.length > 60) this.rounds.shift();
    this.fit();
  }

  fit() {
    const r = this.rounds;
    if (r.length === 1) {
      this.a = r[0].dev - r[0].host;
      this.b = 1;
      this.valid = true;
      return;
    }
    const n = r.length;
    const mh = r.reduce((s, p) => s + p.host, 0) / n;
    const md = r.reduce((s, p) => s + p.dev, 0) / n;
    let sxx = 0, sxy = 0;
    for (const p of r) { sxx += (p.host - mh) ** 2; sxy += (p.host - mh) * (p.dev - md); }
    // BLE timing jitter (connection interval) is several ms, so the slope is only trusted
    // after >= 60 s and 6 rounds; until then drift is assumed 0 (crystal: tens of ppm).
    const span = r[n - 1].host - r[0].host;
    const slope = sxx > 0 ? sxy / sxx : 1;
    this.b = span >= 60e6 && n >= 6 && Math.abs(slope - 1) < 500e-6 ? slope : 1;
    this.a = md - this.b * mh;
    this.valid = true;
  }

  get driftPpm() { return (this.b - 1) * 1e6; }
  get bestRttMs() { return this.rounds.length ? Math.min(...this.rounds.map((p) => p.rtt)) : NaN; }

  /** device us (unwrapped) -> host ms */
  toHostMs(devUs) { return ((devUs - this.a) / this.b) / 1000; }
}

/**
 * Robust per-session sample clock: fits  t = t0 + period * (seq - seq0)  to the
 * device timestamps of a recording. The IMU's own oscillator is stable over minutes but
 * differs from its nominal ODR by up to a few % (board #1: 105.47 Hz instead of 104), and
 * the per-packet timestamps carry jitter and occasional phase steps (firmware time model
 * disturbed by loop stalls). One straight line through all samples removes both.
 * Iterative least squares with outlier rejection; if the data cannot be described by a
 * single line (real time gap, e.g. FIFO overrun), returns ok:false and callers keep the
 * original timestamps.
 * @param {ArrayLike<number>} seq   sample sequence numbers (increasing)
 * @param {ArrayLike<number>} tUs   device time of each sample (unwrapped microseconds)
 * @param {{nominalPeriodUs?:number, tolUs?:number}} opt
 */
export function fitSampleClock(seq, tUs, { nominalPeriodUs = 1e6 / 104, tolUs = 3000 } = {}) {
  const n = seq.length;
  if (n < 50) return { ok: false, reason: 'too few samples' };
  const s0 = seq[0];
  let use = new Uint8Array(n).fill(1);
  let a = 0, b = nominalPeriodUs, inliers = n;
  for (let iter = 0; iter < 6; iter++) {
    let m = 0, sx = 0, sy = 0;
    for (let i = 0; i < n; i++) if (use[i]) { m++; sx += seq[i] - s0; sy += tUs[i]; }
    if (m < 50) return { ok: false, reason: 'too few inliers' };
    const mx = sx / m, my = sy / m;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) if (use[i]) { const dx = seq[i] - s0 - mx; sxx += dx * dx; sxy += dx * (tUs[i] - my); }
    b = sxx > 0 ? sxy / sxx : nominalPeriodUs;
    a = my - b * mx;
    // threshold: tolerance, tightened on later iterations
    const thr = iter === 0 ? tolUs * 50 : tolUs;
    const next = new Uint8Array(n);
    inliers = 0;
    for (let i = 0; i < n; i++) if (Math.abs(tUs[i] - (a + b * (seq[i] - s0))) <= thr) { next[i] = 1; inliers++; }
    use = next;
  }
  const ok = Math.abs(b / nominalPeriodUs - 1) < 0.06 && inliers >= 0.8 * n;
  return {
    ok, reason: ok ? '' : 'timestamps not linear (time gap or bad clock)',
    periodUs: b, hz: 1e6 / b, inlierFrac: inliers / n,
    t: (s) => a + b * (s - s0),
  };
}

/** Unwraps u32 device timestamps of a stream (monotonic sequence). */
export class Unwrapper32 {
  constructor() { this.base = 0; this.last = null; }
  next(v) {
    if (this.last !== null && v < this.last && this.last - v > 2 ** 31) this.base += 2 ** 32;
    this.last = v;
    return this.base + v;
  }
}
