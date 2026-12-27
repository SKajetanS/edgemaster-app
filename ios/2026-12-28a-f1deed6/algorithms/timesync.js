// Clock synchronisation between the host and each sensor.
//
// Each TIME_SYNC exchange gives (tSend, tRecv) on the host clock and deviceRx (device us)
// captured when the device processed the command. The best samples are those with the
// smallest round-trip time. We fit  device_us = a + b * host_us  with a linear regression
// over the min-RTT sample of each round, which yields offset (a) and drift (b-1, ppm).
// Device timestamps of IMU samples are then mapped to the host timeline with the inverse
// model, so both boots share one time axis.

const W32 = 2 ** 32;
const HOST_EPOCH_MS = Date.UTC(2026, 0, 1);
/** Host clock (ms) for everything that is compared with sensor time. Based on the wall clock
 *  because performance.now() may stop while the phone sleeps and restarts at 0 when the app is
 *  reloaded; a recording has to survive both. */
export const hostNow = () => Date.now() - HOST_EPOCH_MS;
/** The value congruent to v32 (u32 counter) that lies closest to `expected`. */
export const unwrapNear = (v32, expected) => v32 + W32 * Math.round((expected - v32) / W32);

export class ClockModel {
  constructor() {
    this.rounds = [];      // {host, dev, rtt} - best ping of each round
    this.current = [];     // pings of the current round
    this.a = 0;
    this.b = 1;
    this.valid = false;
    this.last = null;      // {dev, host} of the previous ping, both us, dev unwrapped
  }

  /** Plain object for the recording journal / clock restored from it. */
  toJSON() { return { rounds: this.rounds.map((r) => ({ ...r })), last: this.last }; }
  static from(o) {
    const c = new ClockModel();
    c.rounds = (o?.rounds ?? []).map((r) => ({ ...r }));
    c.last = o?.last ?? null;
    if (c.rounds.length) c.fit();
    return c;
  }
  /** Continues this model with the rounds of a newer one of the same sensor (app restarted). */
  absorb(newer) {
    for (const r of newer.rounds) this.rounds.push({ ...r, dev: this.unwrap(((r.dev % W32) + W32) % W32, r.host) });
    while (this.rounds.length > 60) this.rounds.shift();
    if (this.rounds.length) this.fit();
  }

  /** The device clock is u32 us and wraps every 71.6 min. The host time elapsed since the last
   *  ping tells how many wraps happened, however long the pause was (locked phone). */
  unwrap(dev32, hostUs) {
    const dev = this.last ? unwrapNear(dev32, this.last.dev + (hostUs - this.last.host)) : dev32;
    this.last = { dev, host: hostUs };
    return dev;
  }

  /** host times in ms (hostNow()), device in us (u32). */
  addPing(tSendMs, tRecvMs, devUs32) {
    if (tRecvMs < tSendMs) return;   // wall clock stepped back during the exchange
    const host = ((tSendMs + tRecvMs) / 2) * 1000;
    this.current.push({ host, dev: this.unwrap(devUs32, host), rtt: tRecvMs - tSendMs });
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
  if (!ok) { const c = fitDrifting(seq, tUs, nominalPeriodUs, tolUs); if (c) return c; }
  return {
    ok, reason: ok ? '' : 'timestamps not linear (time gap or bad clock)',
    periodUs: b, hz: 1e6 / b, inlierFrac: inliers / n,
    t: (s) => a + b * (s - s0),
  };
}

/**
 * Long recordings: the rate of the IMU moves by about 0.01 % with its temperature (seen on the
 * slope, up to 90 ms off one line in 2 h). A line with a slowly changing correction: the median
 * deviation of every 30 s, joined by straight lines. A real gap in time bends it too sharply -> null.
 */
function fitDrifting(seq, tUs, nominalPeriodUs, tolUs) {
  const n = seq.length, s0 = seq[0], a = tUs[0], b = (tUs[n - 1] - a) / (seq[n - 1] - s0);
  if (!(Math.abs(b / nominalPeriodUs - 1) < 0.06)) return null;
  const step = Math.round(30e6 / b), ks = [], kr = [];
  for (let i = 0; i < n;) {
    const end = seq[i] - ((seq[i] - s0) % step) + step, r = [];
    let sum = 0;
    for (; i < n && seq[i] < end; i++) { r.push(tUs[i] - (a + b * (seq[i] - s0))); sum += seq[i] - s0; }
    if (r.length < 200) continue;
    ks.push(sum / r.length); kr.push(r.sort((x, y) => x - y)[r.length >> 1]);
  }
  if (ks.length < 3) return null;
  for (let k = 1; k < ks.length; k++) if (Math.abs(kr[k] - kr[k - 1]) > 500e-6 * b * (ks[k] - ks[k - 1])) return null;
  let k = 1;
  const t = (s) => {
    const x = s - s0;
    while (k > 1 && x < ks[k - 1]) k--;
    while (k < ks.length - 1 && x > ks[k]) k++;
    return a + b * x + kr[k - 1] + ((kr[k] - kr[k - 1]) * (x - ks[k - 1])) / (ks[k] - ks[k - 1]);
  };
  let inliers = 0;
  for (let i = 0; i < n; i++) if (Math.abs(tUs[i] - t(seq[i])) <= tolUs) inliers++;
  return inliers >= 0.95 * n ? { ok: true, reason: '', drifting: true, periodUs: b, hz: 1e6 / b, inlierFrac: inliers / n, t } : null;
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
