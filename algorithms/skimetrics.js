// Ski technique metrics from two boot-mounted IMUs.
//
// Input: per boot arrays on a COMMON host timeline (ms) after clock sync:
//   { t:number[], roll:number[] (deg, + = tilted right), g:number[] (|a| in g),
//     accB:number[][] (boot frame, g) }
//
// What is measured vs estimated (also shown in the UI):
//  * turn count / direction / duration  - derived from boot tilt (edge) sign changes.
//  * edge angle                          - ESTIMATED boot roll relative to GRAVITY (not
//                                          to the snow surface; on a traverse the slope adds
//                                          to it). Boot roll != ski edge angle when the
//                                          boot flexes or the binding plate is tilted.
//  * g-force                              - measured specific force at the boot.
//  * symmetry, edge-change rate, edge timing lag, rhythm, smoothness - EXPERIMENTAL
//    indices, not validated against a reference system.
// Ski pressure / load distribution and body balance are NOT measured by this system.

export const METRIC_INFO = {
  turnCount: { unit: '', experimental: false },
  turnDuration: { unit: 's', experimental: false },
  maxEdge: { unit: 'deg', experimental: true, note: 'boot roll vs gravity, estimate' },
  symmetry: { unit: '%', experimental: true },
  edgeChangeRate: { unit: 'deg/s', experimental: true },
  edgeLag: { unit: 'ms', experimental: true },
  peakG: { unit: 'g', experimental: false },
  rhythm: { unit: '%CV', experimental: true },
  smoothness: { unit: '', experimental: true },
  slope: { unit: 'deg', experimental: true, note: 'height of the phone / way down the fall line' },
  flex: { unit: 'deg', experimental: true, note: 'boot shaft against the calibration posture; an angle, not a pressure' },
  switchShare: { unit: '%', experimental: true, note: 'snowboard: turns made tail first' },
  turnRadius: { unit: 'm', experimental: true, note: 'phone speed / boot rotation, estimate' },
};

/** Linear interpolation of y(t) onto grid tg (t ascending). */
export function resample(t, y, tg) {
  const out = new Float64Array(tg.length);
  let j = 0;
  for (let i = 0; i < tg.length; i++) {
    const x = tg[i];
    while (j < t.length - 2 && t[j + 1] < x) j++;
    const t0 = t[j], t1 = t[j + 1];
    if (t1 === undefined || t1 === t0) { out[i] = y[j]; continue; }
    const a = Math.min(1, Math.max(0, (x - t0) / (t1 - t0)));
    out[i] = y[j] + a * (y[j + 1] - y[j]);
  }
  return out;
}

/** 2nd-order Butterworth low-pass, zero-phase (forward + backward). */
export function lowpass(x, fc, fs) {
  const k = Math.tan(Math.PI * fc / fs);
  const q = Math.SQRT1_2;
  const norm = 1 / (1 + k / q + k * k);
  const b0 = k * k * norm, b1 = 2 * b0, b2 = b0;
  const a1 = 2 * (k * k - 1) * norm, a2 = (1 - k / q + k * k) * norm;
  const pass = (inp) => {
    const out = new Float64Array(inp.length);
    let x1 = inp[0], x2 = inp[0], y1 = inp[0], y2 = inp[0];
    for (let i = 0; i < inp.length; i++) {
      const y = b0 * inp[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = inp[i]; y2 = y1; y1 = y;
      out[i] = y;
    }
    return out;
  };
  const f = pass(x);
  f.reverse();
  const r = pass(f);
  r.reverse();
  return r;
}

function derivative(x, fs) {
  const d = new Float64Array(x.length);
  for (let i = 1; i < x.length - 1; i++) d[i] = (x[i + 1] - x[i - 1]) * fs / 2;
  if (x.length > 1) { d[0] = d[1]; d[x.length - 1] = d[x.length - 2]; }
  return d;
}

/** Zero crossings with hysteresis: the signal must reach +-thr between crossings. */
export function hysteresisCrossings(x, thr) {
  const out = []; // {i (fractional index), dir: +1 rising (to right), -1 falling}
  let state = 0;  // -1 below -thr, +1 above +thr
  let lastZero = null;
  for (let i = 1; i < x.length; i++) {
    if ((x[i - 1] <= 0 && x[i] > 0) || (x[i - 1] >= 0 && x[i] < 0)) {
      lastZero = i - 1 + x[i - 1] / (x[i - 1] - x[i]);
    }
    if (x[i] > thr && state !== 1) {
      if (state === -1 && lastZero !== null) out.push({ i: lastZero, dir: 1 });
      state = 1;
    } else if (x[i] < -thr && state !== -1) {
      if (state === 1 && lastZero !== null) out.push({ i: lastZero, dir: -1 });
      state = -1;
    }
  }
  return out;
}

function zeroCrossNear(x, iCenter, halfWin) {
  const a = Math.max(1, Math.floor(iCenter - halfWin));
  const b = Math.min(x.length - 1, Math.ceil(iCenter + halfWin));
  let best = null;
  for (let i = a; i <= b; i++) {
    if ((x[i - 1] <= 0 && x[i] > 0) || (x[i - 1] >= 0 && x[i] < 0)) {
      const z = i - 1 + x[i - 1] / (x[i - 1] - x[i]);
      if (best === null || Math.abs(z - iCenter) < Math.abs(best - iCenter)) best = z;
    }
  }
  return best;
}

const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const LOAD_HZ = 2;
const std = (a) => {
  if (a.length < 2) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
};
/** Symmetry index in %, 0 = perfectly symmetric; sign: + means a > b. */
export const symmetryIndex = (a, b) => (a + b === 0 ? 0 : (200 * (a - b)) / (a + b));

/**
 * @param {{left:object, right:object}} boots   {t, roll, acc: [ax, ay, az] (g, any axes) or g}
 * @param {object} o   exclude: [{t0, t1}] parts that are not skiing, see notSkiing() in gps.js
 */
export function analyzeSession(boots, { fs = 50, fcEdge = 1.5, edgeThr = 6, minTurnS = 0.4, maxTurnS = 6, exclude = [] } = {}) {
  const L = boots.left, R = boots.right;
  const hasL = L && L.t.length > 10, hasR = R && R.t.length > 10;
  if (!hasL && !hasR) return { ok: false, reason: 'no data' };
  const t0 = Math.max(hasL ? L.t[0] : -Infinity, hasR ? R.t[0] : -Infinity);
  const t1 = Math.min(hasL ? L.t[L.t.length - 1] : Infinity, hasR ? R.t[R.t.length - 1] : Infinity);
  if (!(t1 - t0 > 2000)) return { ok: false, reason: 'common time span too short' };
  const n = Math.floor(((t1 - t0) / 1000) * fs);
  const tg = new Float64Array(n);
  for (let i = 0; i < n; i++) tg[i] = t0 + (i * 1000) / fs;

  // Load: the acceleration below 2 Hz. Knocks from the snow reach 10 g and say nothing about the
  // turn. Filtered axis by axis, so that vibration does not add up as in the size of the vector.
  const load = (B) => {
    const m = B.t.length, hz = (1000 * (m - 1)) / (B.t[m - 1] - B.t[0]);
    if (!B.acc) return lowpass(B.g, LOAD_HZ, hz);
    const [x, y, z] = B.acc.map((a) => lowpass(a, LOAD_HZ, hz));
    return x.map((v, i) => Math.hypot(v, y[i], z[i]));
  };
  const prep = (B) => {
    if (!B || B.t.length <= 10) return null;
    const roll = lowpass(resample(B.t, B.roll, tg), fcEdge, fs);
    const g = resample(B.t, load(B), tg);
    const rollRate = derivative(roll, fs);
    return { roll, g, rollRate, rollAcc: derivative(rollRate, fs) };
  };
  const pl = prep(L), pr = prep(R);
  // combined edge signal: mean of the available boots
  const comb = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = pl ? pl.roll[i] : null, b = pr ? pr.roll[i] : null;
    comb[i] = a !== null && b !== null ? (a + b) / 2 : (a ?? b);
  }
  const skiing = (i) => { const t = t0 + (i * 1000) / fs; return !exclude.some((x) => t >= x.t0 && t <= x.t1); };
  const xs = hysteresisCrossings(comb, edgeThr).filter((c) => skiing(c.i));

  const turns = [];
  const transitions = [];
  for (const c of xs) {
    const tr = { t: t0 + (c.i * 1000) / fs, toDir: c.dir > 0 ? 'right' : 'left' };
    const win = 0.4 * fs;
    const zl = pl ? zeroCrossNear(pl.roll, c.i, win) : null;
    const zr = pr ? zeroCrossNear(pr.roll, c.i, win) : null;
    if (zl !== null && zr !== null) tr.edgeLagMs = ((zr - zl) * 1000) / fs; // + : right boot later
    const rates = [];
    for (const p of [pl, pr]) {
      if (!p) continue;
      let m = 0;
      for (let i = Math.max(0, Math.floor(c.i - win)); i < Math.min(n, Math.ceil(c.i + win)); i++) m = Math.max(m, Math.abs(p.rollRate[i]));
      rates.push(m);
    }
    tr.edgeChangeRate = mean(rates);
    transitions.push(tr);
  }
  for (let k = 0; k + 1 < xs.length; k++) {
    const a = xs[k], b = xs[k + 1];
    const dur = (b.i - a.i) / fs;
    if (dur < minTurnS || dur > maxTurnS) continue;
    const dir = a.dir > 0 ? 'right' : 'left';
    const sgn = a.dir > 0 ? 1 : -1;
    const i0 = Math.max(0, Math.floor(a.i)), i1 = Math.min(n - 1, Math.ceil(b.i));
    const turn = { tStart: t0 + (a.i * 1000) / fs, tEnd: t0 + (b.i * 1000) / fs, duration: dur, dir };
    let peakG = 0, jerk = 0, cnt = 0;
    for (const [name, p] of [['left', pl], ['right', pr]]) {
      if (!p) continue;
      let m = 0;
      for (let i = i0; i <= i1; i++) {
        m = Math.max(m, sgn * p.roll[i]);
        peakG = Math.max(peakG, p.g[i]);
        jerk += p.rollAcc[i] ** 2;
        cnt++;
      }
      turn[name === 'left' ? 'maxEdgeL' : 'maxEdgeR'] = m;
    }
    turn.peakG = peakG;
    // smoothness: RMS roll acceleration normalised by edge amplitude and turn rate (dimensionless)
    const amp = Math.max(turn.maxEdgeL ?? 0, turn.maxEdgeR ?? 0, 1);
    turn.roughness = Math.sqrt(jerk / Math.max(cnt, 1)) / (amp * (Math.PI / dur) ** 2);
    turn.edgeLagMs = transitions[k]?.edgeLagMs;
    turns.push(turn);
  }

  const left = turns.filter((x) => x.dir === 'left');
  const right = turns.filter((x) => x.dir === 'right');
  const edgeOf = (x) => Math.max(x.maxEdgeL ?? 0, x.maxEdgeR ?? 0);
  const durs = turns.map((x) => x.duration);
  const summary = {
    turnCount: turns.length,
    leftTurns: left.length,
    rightTurns: right.length,
    meanTurnDuration: mean(durs),
    cadencePerMin: turns.length ? 60 / mean(durs) : 0,
    rhythmCV: (100 * std(durs)) / mean(durs),
    maxEdgeL: Math.max(0, ...turns.map((x) => x.maxEdgeL ?? 0)),
    maxEdgeR: Math.max(0, ...turns.map((x) => x.maxEdgeR ?? 0)),
    meanEdgeLeftTurns: mean(left.map(edgeOf)),
    meanEdgeRightTurns: mean(right.map(edgeOf)),
    // turn-direction symmetry (left vs right turns) and leg symmetry (left vs right boot)
    turnSymmetry: symmetryIndex(mean(left.map(edgeOf)), mean(right.map(edgeOf))),
    legSymmetry: pl && pr ? symmetryIndex(mean(turns.map((x) => x.maxEdgeL)), mean(turns.map((x) => x.maxEdgeR))) : NaN,
    meanEdgeChangeRate: mean(transitions.map((x) => x.edgeChangeRate)),
    meanEdgeLagMs: mean(transitions.filter((x) => x.edgeLagMs !== undefined).map((x) => x.edgeLagMs)),
    peakG: Math.max(0, ...turns.map((x) => x.peakG)),
    meanPeakG: mean(turns.map((x) => x.peakG)),
    smoothness: turns.length ? 1 / (1 + mean(turns.map((x) => x.roughness))) : NaN, // 0..1, higher = smoother
  };
  return { ok: true, fs, t0, t1, turns, transitions, summary, comb: { t: tg, edge: comb } };
}
