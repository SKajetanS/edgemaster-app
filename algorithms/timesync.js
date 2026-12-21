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

/** Unwraps u32 device timestamps of a stream (monotonic sequence). */
export class Unwrapper32 {
  constructor() { this.base = 0; this.last = null; }
  next(v) {
    if (this.last !== null && v < this.last && this.last - v > 2 ** 31) this.base += 2 ** 32;
    this.last = v;
    return this.base + v;
  }
}
