// After a run: angle of the skis to the SNOW, slope of the piste and forward flex of the boots.
// Needs a track with altitude and calibrated sensors. UI-free. EXPERIMENTAL: checked on made-up
// runs only (docs/SLOPE_EXPERIMENT.md, tools/slope_experiment.mjs), not on snow.
//
//  * Attitude: the acceleration of the turn is computed from speed, direction and slope and taken
//    out of the accelerometer, so that gravity is left. The live filter (ahrs.js) cannot do this
//    and reads too small edge angles in long turns. Forwards and backwards over the run.
//  * Direction of the ski: at right angles to the cross axis of the boot and in the plane of the
//    snow. Flexing the boot turns it about just that cross axis and changes nothing.
//  * Slope: height lost / way made down the fall line; the fall line is the mean direction.
//  * What is left of the tilt after the slope: sideways = edge angle, forwards = flex of the boot
//    against the posture during the calibration.
import { m3, v3, RAD, DEG } from './math3d.js';
import { Mahony } from './ahrs.js';
import { rawToUnits } from './pipeline.js';
import { estimatePath } from './path.js';

const G = 9.81;
const MARGIN_MS = 8000, MIN_MS = 15000, GAP_MS = 250, EDGE_MS = 3000, HALF_MS = 10000;
const KP = 0.2, KI = 0.004, PASSES = 6, ROUNDS = 3;

function box(x, h) {
  const n = x.length, c = new Float64Array(n + 1), out = new Float64Array(n);
  for (let i = 0; i < n; i++) c[i + 1] = c[i] + x[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - h), b = Math.min(n, i + h + 1); out[i] = (c[b] - c[a]) / (b - a); }
  return out;
}

/**
 * @param {number[][]} acc g, @param {number[][]} gyr deg/s, both in boot axes at equal steps of dt (s)
 * @param {ArrayLike<number>} v speed m/s, @param {ArrayLike<number>} sa sine of the slope
 * @returns {{up:number[][], yaw:Float64Array, psi:Float64Array}} vertical in boot axes, rotation
 *   about it (deg/s), direction of the ski in the snow plane from the fall line (rad, + = left)
 */
export function attitudeAfter(acc, gyr, dt, v, sa) {
  const n = acc.length, m = new Mahony({ kp: KP, ki: KI }), W = Math.round(HALF_MS / 1000 / dt), S = Math.max(1, Math.round(0.06 / dt));
  m.initFromAccel(v3.mean(acc.slice(0, Math.round(0.3 / dt))));
  m.elapsed = 1e3;                       // no fast start: the passes take care of it
  const nrm = Array.from({ length: n }, () => [0, 0, 1]), ups = [], psi = new Float64Array(n);
  let turn = null;                       // acceleration in world axes, g
  for (let pass = 0; pass < PASSES; pass++) {
    const back = pass % 2 === 1, up = new Array(n), fw = new Array(n);
    if (pass) m.bias = m.bias.map((x) => -x);
    let w = 0;
    for (let k = 0; k < n; k++) {
      const i = back ? n - 1 - k : k, R = m3q(m.q);
      let a = turn?.[i];
      if (!a) {
        const f = v3.normalize(v3.cross([R[0][1], R[1][1], R[2][1]], nrm[i]));
        w += Math.min(1, 15 * dt) * (v3.dot(R[2], gyr[i]) - w);
        const c = (v[i] * w * RAD) / G;
        a = [-f[1] * c, f[0] * c, 0];
      }
      const f = [R[0][0] * a[0] + R[1][0] * a[1] + R[2][0] * a[2], R[0][1] * a[0] + R[1][1] * a[1] + R[2][1] * a[2], R[0][2] * a[0] + R[1][2] * a[1] + R[2][2] * a[2]];
      m.update(v3.scale(gyr[i], back ? -RAD : RAD), v3.sub(acc[i], f), dt);
      const Q = m3q(m.q);
      up[i] = Q[2];
      fw[i] = v3.normalize(v3.cross([Q[0][1], Q[1][1], Q[2][1]], nrm[i]));
    }
    ups.push(up);
    const vel = [0, 1, 2].map((j) => fw.map((f, i) => v[i] * f[j]));
    const mx = box(vel[0], W), my = box(vel[1], W), sm = vel.map((x) => box(x, S));
    for (let i = 0; i < n; i++) {
      const h = Math.hypot(mx[i], my[i]) || 1, c = mx[i] / h, q = my[i] / h, ca = Math.sqrt(1 - sa[i] * sa[i]), f = fw[i];
      nrm[i] = [sa[i] * c, sa[i] * q, ca];
      psi[i] = Math.atan2(f[1] * c - f[0] * q, (f[0] * c + f[1] * q) * ca - f[2] * sa[i]);
    }
    turn = fw.map((_, i) => { const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1); return sm.map((x) => (x[b] - x[a]) / ((b - a) * dt * G)); });
  }
  const last = ups[PASSES - 1], prev = ups[PASSES - 2];
  return { up: last.map((u, i) => v3.normalize(v3.add(u, prev[i]))), yaw: box(gyr.map((g, i) => v3.dot(g, last[i])), S), psi };
}
function m3q([w, x, y, z]) {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

/** Edge angle (+ = tilted right) and forward flex, deg, from the vertical in boot axes. */
export function edgeAndFlex(u, sa, psi) {
  const ca = Math.sqrt(1 - sa * sa), x = -sa * Math.cos(psi), y = sa * Math.sin(psi), z = Math.sqrt(Math.max(0.01, 1 - x * x - u[1] * u[1]));
  return { edge: (Math.atan2(u[1], z) - Math.atan2(y, ca)) * DEG, flex: (Math.atan2(-u[0], u[2]) - Math.atan2(-x, z)) * DEG };
}

/**
 * @param {{t:ArrayLike<number>, raw:Int16Array, cal:object|null}[]} devices  session.devices
 * @param {{roll, pitch, yaw}[]} processed  results of the live filter, same order
 * @param {object|null} track  analyzeTrack()
 * @returns {null | {boots: ({roll, pitch, yaw, flex}|null)[], runs: {t0, t1, slope, steepest}[]}}
 *   roll/pitch/yaw: whole recording, corrected inside the runs (pitch 0: the ski lies on the snow);
 *   flex: NaN outside; slope in deg
 */
export function snowAngles(devices, processed, track) {
  if (!track) return null;
  const { pts } = track, tP = pts[0].t, jobs = [];
  for (const run of track.runs) {
    if (run.t1 - run.t0 < MIN_MS) continue;
    const inRun = pts.filter((p) => p.t >= run.t0 && p.t <= run.t1);
    if (inRun.filter((p) => !p.ok || p.h === null).length > 0.1 * inRun.length) continue;
    const parts = [];
    devices.forEach((d, k) => {
      if (!d.cal) return;                // axes of the boot unknown
      const { t } = d, find = (x) => { let a = 0, b = t.length; while (a < b) { const m = (a + b) >> 1; if (t[m] < x) a = m + 1; else b = m; } return a; };
      let a = find(run.t0 - MARGIN_MS), b = find(run.t1 + MARGIN_MS);
      const from = find(run.t0), to = find(run.t1);
      // the track may begin or end a little before or after the samples
      if (to - from < 500 || t[from] - run.t0 > EDGE_MS || run.t1 - t[to - 1] > EDGE_MS) return;
      for (let i = from; i > a; i--) if (t[i] - t[i - 1] > GAP_MS) { a = i; break; }
      for (let i = from + 1; i < b; i++) if (t[i] - t[i - 1] > GAP_MS) { if (i < to) return; b = i; break; }
      const n = (b - a) >> 1, acc = [], gyr = [], tm = new Float64Array(n), R = d.cal.R, bias = d.cal.gyroBias;
      for (let i = 0; i < n; i++) {      // pairs of samples: half the work, less vibration
        const j = a + 2 * i, p = rawToUnits(d.raw.subarray(j * 6, j * 6 + 6)), q = rawToUnits(d.raw.subarray(j * 6 + 6, j * 6 + 12));
        acc.push(m3.mulVec(R, v3.scale(v3.add(p.acc, q.acc), 0.5)));
        gyr.push(m3.mulVec(R, v3.sub(v3.scale(v3.add(p.gyr, q.gyr), 0.5), bias)));
        tm[i] = (t[j] + t[j + 1]) / 2;
      }
      parts.push({ k, a, n, t0: Math.max(run.t0, t[from]), t1: Math.min(run.t1, t[to - 1]), acc, gyr, tm, dt: (tm[n - 1] - tm[0]) / 1000 / (n - 1) });
    });
    if (parts.length) jobs.push({ run, parts });
  }
  if (!jobs.length) return null;

  const yaw = processed.map((p) => Float32Array.from(p.yaw)), H = HALF_MS / 100;
  for (let round = 0; round < ROUNDS; round++) {
    // the path needs the rotation about the vertical, the attitude needs speed and slope
    const path = estimatePath(track, devices.map((d, k) => ({ t: d.t, yaw: yaw[k] }))), last = path.length - 1;
    const near = (t) => Math.min(last, Math.max(0, Math.round((t - tP) / 100)));
    for (const { run, parts } of jobs) {
      const i0 = near(Math.min(...parts.map((p) => p.tm[0]))), i1 = near(Math.max(...parts.map((p) => p.tm[p.n - 1])));
      const cos = new Float64Array(i1 - i0 + 1), cnt = new Uint16Array(i1 - i0 + 1);
      for (const p of parts) if (p.psi) for (let i = 0; i < p.n; i++) { const j = near(p.tm[i]) - i0; cos[j] += Math.cos(p.psi[i]); cnt[j]++; }
      const way = new Float64Array(cos.length + 1);
      for (let j = 0; j < cos.length; j++) way[j + 1] = way[j] + path[i0 + j].v * (cnt[j] ? cos[j] / cnt[j] : 1) * 0.1;
      const r0 = Math.max(0, near(run.t0) - i0), r1 = Math.min(cos.length - 1, near(run.t1) - i0), h = (j) => path[i0 + j].h;
      const lim = (x) => Math.max(0, Math.min(0.8, x)), whole = lim((h(r0) - h(r1)) / Math.max(1, way[r1] - way[r0]));
      const slope = Float64Array.from(cos, (_, j) => {
        const a = Math.max(0, j - H), b = Math.min(cos.length - 1, j + H), w = way[b] - way[a];
        return w < 30 || h(a) === null || h(b) === null ? whole : lim((h(a) - h(b)) / w);
      });
      const deg = Array.from(slope.subarray(r0, r1 + 1), (x) => Math.asin(x) * DEG);
      run.snow = { slope: Math.asin(whole) * DEG, steepest: Math.max(...deg) };
      for (const p of parts) {
        const sa = Float64Array.from(p.tm, (t) => slope[near(t) - i0]), v = Float64Array.from(p.tm, (t) => { const s = Math.min(last - 1e-6, Math.max(0, (t - tP) / 100)), i = Math.floor(s); return path[i].v + (path[i + 1].v - path[i].v) * (s - i); });
        const r = attitudeAfter(p.acc, p.gyr, p.dt, v, sa);
        Object.assign(p, r, { sa });
        for (let i = 0; i < p.n; i++) yaw[p.k][p.a + 2 * i] = yaw[p.k][p.a + 2 * i + 1] = r.yaw[i];
      }
    }
  }
  const boots = devices.map(() => null);
  for (const { parts } of jobs) for (const p of parts) {
    const src = processed[p.k], t = devices[p.k].t;
    const o = (boots[p.k] ??= { roll: Float32Array.from(src.roll), pitch: Float32Array.from(src.pitch), yaw: yaw[p.k], flex: new Float32Array(t.length).fill(NaN) });
    for (let i = 0; i < p.n; i++) for (const j of [p.a + 2 * i, p.a + 2 * i + 1]) {
      const w = Math.min(1, (t[j] - p.t0) / 1000, (p.t1 - t[j]) / 1000);
      if (w <= 0) continue;
      const r = edgeAndFlex(p.up[i], p.sa[i], p.psi[i]);
      o.roll[j] = w * r.edge + (1 - w) * src.roll[j];
      o.pitch[j] = (1 - w) * src.pitch[j];
      o.flex[j] = r.flex;
    }
  }
  return { boots, runs: jobs.map(({ run }) => ({ t0: run.t0, t1: run.t1, ...run.snow })) };
}

/** Mean flex of one boot in the first and the second half of the turns, deg. */
export function flexInTurns(turns, t, flex) {
  const sum = [0, 0];
  let n = 0, i = 0;
  for (const x of turns) {
    const s = [0, 0], c = [0, 0], mid = (x.tStart + x.tEnd) / 2;
    while (i < t.length && t[i] < x.tStart) i++;
    let ok = true;
    for (; i < t.length && t[i] <= x.tEnd; i++) { const k = t[i] < mid ? 0 : 1; if (Number.isNaN(flex[i])) ok = false; s[k] += flex[i]; c[k]++; }
    if (!ok || !c[0] || !c[1]) continue;
    sum[0] += s[0] / c[0]; sum[1] += s[1] / c[1]; n++;
  }
  return n ? { first: sum[0] / n, second: sum[1] / n, n } : null;
}
