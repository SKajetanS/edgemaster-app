// Likely path between the GPS fixes: position of the phone (about 1 per second, a few metres
// off) combined with the rotation of the boots about the vertical (104 per second). UI-free.
//
// ESTIMATE, for showing a run: the shape of the turns comes from the boots, the place from the
// receiver. Not accurate enough to compare lines to a metre.
//
// Model, positions and velocities as complex numbers (x east, y north):
//   velocity = v(t) * exp(i * integral of the rotation rate) * c(t)
// v comes from the receiver; c is an unknown that changes slowly: its angle is the missing
// absolute heading (plus gyroscope drift and side slip), its length a speed correction. This is
// linear in the position and c, so a Kalman filter with a backward pass gives the best path for
// the whole recording at once, without a starting guess for the heading.

const RAD = Math.PI / 180;
const STEP_MS = 100, DT = STEP_MS / 1000;
const Q_POS = 0.3 ** 2 * DT;     // m^2 per step: movement that the skis do not show (side slip)
const Q_DIR = 0.05 ** 2 * DT;    // per step: how fast c may change
const CAM_S = 2;                 // half width of the averaging for the direction of view

/** Mean rotation rate (rad/s, + = left) of the available boots in every step; 0 on lifts. */
function rates(boots, segs, t0, n) {
  const sum = new Float64Array(n), cnt = new Uint16Array(n);
  for (const b of boots) for (let i = 0; i < b.t.length; i++) {
    const k = Math.floor((b.t[i] - t0) / STEP_MS);
    if (k >= 0 && k < n) { sum[k] += b.yaw[i]; cnt[k]++; }
  }
  for (let k = 0; k < n; k++) sum[k] = cnt[k] ? (sum[k] / cnt[k]) * RAD : 0;
  for (const s of segs) if (s.kind === 'lift') sum.fill(0, Math.max(0, Math.floor((s.t0 - t0) / STEP_MS)), Math.min(n, Math.floor((s.t1 - t0) / STEP_MS)));
  return sum;
}

/** Filter + backward pass. Returns position and c for every step. */
function smooth(ur, ui, meas, n) {
  const pr = new Float64Array(n), pi = new Float64Array(n), cr = new Float64Array(n), ci = new Float64Array(n);
  // covariance [[a, b], [conj(b), d]], a and d real
  const a = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n), d = new Float64Array(n);
  let m = 0;
  pr[0] = meas[0].x; pi[0] = meas[0].y; a[0] = 100; d[0] = 1;
  for (let k = 0; k < n; k++) {
    if (k) {
      const j = k - 1, x = ur[j], y = ui[j];
      pr[k] = pr[j] + x * cr[j] - y * ci[j]; pi[k] = pi[j] + x * ci[j] + y * cr[j]; cr[k] = cr[j]; ci[k] = ci[j];
      a[k] = a[j] + 2 * (x * br[j] + y * bi[j]) + (x * x + y * y) * d[j] + Q_POS;
      br[k] = br[j] + x * d[j]; bi[k] = bi[j] + y * d[j]; d[k] = d[j] + Q_DIR;
    }
    for (; m < meas.length && meas[m].k <= k; m++) {
      const S = a[k] + meas[m].r, ex = meas[m].x - pr[k], ey = meas[m].y - pi[k], g = a[k] / S, B = br[k], C = bi[k];
      pr[k] += g * ex; pi[k] += g * ey;
      cr[k] += (B * ex + C * ey) / S; ci[k] += (B * ey - C * ex) / S;      // conj(b) * e
      d[k] -= (B * B + C * C) / S; br[k] -= g * B; bi[k] -= g * C; a[k] -= g * a[k];
    }
  }
  for (let k = n - 2; k >= 0; k--) {
    const x = ur[k], y = ui[k], j = k + 1;
    const A = a[k] + 2 * (x * br[k] + y * bi[k]) + (x * x + y * y) * d[k] + Q_POS, Br = br[k] + x * d[k], Bi = bi[k] + y * d[k], D = d[k] + Q_DIR;
    const det = A * D - Br * Br - Bi * Bi;
    const e1r = pr[j] - (pr[k] + x * cr[k] - y * ci[k]), e1i = pi[j] - (pi[k] + x * ci[k] + y * cr[k]), e2r = cr[j] - cr[k], e2i = ci[j] - ci[k];
    const w1r = (D * e1r - (Br * e2r - Bi * e2i)) / det, w1i = (D * e1i - (Br * e2i + Bi * e2r)) / det;
    const w2r = (A * e2r - (Br * e1r + Bi * e1i)) / det, w2i = (A * e2i - (Br * e1i - Bi * e1r)) / det;
    const gr = a[k] + br[k] * x + bi[k] * y, gi = bi[k] * x - br[k] * y;     // a + b conj(u)
    const hr = br[k] + d[k] * x, hi = -bi[k] - d[k] * y;                     // conj(b) + d conj(u)
    pr[k] += gr * w1r - gi * w1i + br[k] * w2r - bi[k] * w2i;
    pi[k] += gr * w1i + gi * w1r + br[k] * w2i + bi[k] * w2r;
    cr[k] += hr * w1r - hi * w1i + d[k] * w2r;
    ci[k] += hr * w1i + hi * w1r + d[k] * w2i;
  }
  return { pr, pi, cr, ci };
}

/**
 * @param {object} track   analyzeTrack()
 * @param {{t:ArrayLike<number>, yaw:ArrayLike<number>}[]} boots  rotation about the vertical, deg/s
 * @returns {{t, x, y, v, h, ok, dir, cam}[]}  ten points per second; dir = heading of the skis,
 *   cam = the same without the single turns (rad, 0 = east, counter-clockwise)
 */
export function estimatePath(track, boots) {
  const { pts, fixes, segs } = track, t0 = pts[0].t, n = Math.floor((pts[pts.length - 1].t - t0) / STEP_MS) + 1;
  const meas = fixes.map((f) => ({ k: Math.round((f.t - t0) / STEP_MS), x: f.x, y: f.y, r: (Math.max(f.acc, 3) / 2) ** 2 }));
  const w = rates(boots, segs, t0, n), v = new Float64Array(n);
  const near = (k) => { const s = k / 10, i = Math.min(pts.length - 2, Math.floor(s)), q = s - i; return [pts[i], pts[i + 1], q]; };
  for (let k = 0; k < n; k++) { const [p, q, m] = near(k); v[k] = p.v + (q.v - p.v) * m; }
  let ang, s, drift = 0;
  const ur = new Float64Array(n), ui = new Float64Array(n);
  for (let pass = 0; pass < 2; pass++) {
    ang = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      if (k) ang[k] = ang[k - 1] + (w[k - 1] ? w[k - 1] + drift : 0) * DT;
      const mid = ang[k] + (w[k] * DT) / 2;
      ur[k] = v[k] * DT * Math.cos(mid); ui[k] = v[k] * DT * Math.sin(mid);
    }
    s = smooth(ur, ui, meas, n);
    if (pass) break;
    // a constant turning of c is gyroscope drift: take it out and repeat
    let num = 0, den = 0;
    for (let k = 1; k < n; k++) {
      if (!w[k - 1] || v[k] < 3) continue;
      num += v[k] * Math.atan2(s.ci[k] * s.cr[k - 1] - s.cr[k] * s.ci[k - 1], s.cr[k] * s.cr[k - 1] + s.ci[k] * s.ci[k - 1]);
      den += v[k] * DT;
    }
    if (den) drift = num / den;
  }
  const out = [];
  for (let k = 0; k < n; k++) {
    const [p, q, m] = near(k);
    out.push({ t: t0 + k * STEP_MS, x: s.pr[k], y: s.pi[k], v: v[k], h: p.h === null || q.h === null ? null : p.h + (q.h - p.h) * m, ok: p.ok, dir: ang[k] + Math.atan2(s.ci[k], s.cr[k]), cam: 0 });
  }
  const W = CAM_S * 10;
  let sx = 0, sy = 0;
  for (let k = -W; k < n; k++) {
    const add = out[k + W], sub = out[k - W - 1];
    if (add) { sx += Math.cos(add.dir); sy += Math.sin(add.dir); }
    if (sub) { sx -= Math.cos(sub.dir); sy -= Math.sin(sub.dir); }
    if (k >= 0) out[k].cam = Math.atan2(sy, sx);
  }
  return out;
}
