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
import { RAD, DEG } from './math3d.js';
import { Mahony } from './ahrs.js';
import { ACC_LSB_G, GYR_LSB_DPS } from './pipeline.js';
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
 * Flat arrays (x, y, z, x, y, z, ...) and no objects inside the loop: it runs over every sample of
 * the runs 36 times. The filter is the one of ahrs.js written out, with a fixed gain.
 * @param {Float64Array} acc g, @param {Float64Array} gyr deg/s, both in boot axes at equal steps of dt (s)
 * @param {ArrayLike<number>} v speed m/s, @param {ArrayLike<number>} sa sine of the slope
 * @returns {{up:Float64Array, yaw:Float64Array, psi:Float64Array}} vertical in boot axes, rotation
 *   about it (deg/s), direction of the ski in the snow plane from the fall line (rad, + = left)
 */
export function attitudeAfter(acc, gyr, dt, v, sa) {
  const n = v.length, F = () => new Float64Array(n), W = Math.round(HALF_MS / 1000 / dt), S = Math.max(1, Math.round(0.06 / dt));
  const start = [0, 0, 0], few = Math.min(n, Math.round(0.3 / dt)), init = new Mahony(), rej = init.accRejectG;
  for (let i = 0; i < few; i++) for (let c = 0; c < 3; c++) start[c] += acc[3 * i + c] / few;
  init.initFromAccel(start);
  let [q0, q1, q2, q3] = init.q, bx = 0, by = 0, bz = 0;
  const nx = F(), ny = F(), nz = F().fill(1), fx = F(), fy = F(), fz = F(), psi = F();
  const vel = [F(), F(), F()], turn = [F(), F(), F()];      // acceleration in world axes, g
  let up = new Float64Array(3 * n), prev = new Float64Array(3 * n);
  for (let pass = 0; pass < PASSES; pass++) {
    const back = pass % 2 === 1, sign = back ? -RAD : RAD;
    [up, prev] = [prev, up];
    if (pass) { bx = -bx; by = -by; bz = -bz; }
    let w = 0;
    for (let k = 0; k < n; k++) {
      const i = back ? n - 1 - k : k, j = 3 * i;
      const r00 = 1 - 2 * (q2 * q2 + q3 * q3), r01 = 2 * (q1 * q2 - q0 * q3), r02 = 2 * (q1 * q3 + q0 * q2);
      const r10 = 2 * (q1 * q2 + q0 * q3), r11 = 1 - 2 * (q1 * q1 + q3 * q3), r12 = 2 * (q2 * q3 - q0 * q1);
      const r20 = 2 * (q1 * q3 - q0 * q2), r21 = 2 * (q2 * q3 + q0 * q1), r22 = 1 - 2 * (q1 * q1 + q2 * q2);
      let tx, ty, tz;
      if (pass) { tx = turn[0][i]; ty = turn[1][i]; tz = turn[2][i]; } else {
        const cx = r11 * nz[i] - r21 * ny[i], cy = r21 * nx[i] - r01 * nz[i], cz = r01 * ny[i] - r11 * nx[i], h = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
        w += Math.min(1, 15 * dt) * (r20 * gyr[j] + r21 * gyr[j + 1] + r22 * gyr[j + 2] - w);
        const c = (v[i] * w * RAD) / G;
        tx = (-cy / h) * c; ty = (cx / h) * c; tz = 0;
      }
      const ax = acc[j] - (r00 * tx + r10 * ty + r20 * tz), ay = acc[j + 1] - (r01 * tx + r11 * ty + r21 * tz), az = acc[j + 2] - (r02 * tx + r12 * ty + r22 * tz);
      let gx = gyr[j] * sign, gy = gyr[j + 1] * sign, gz = gyr[j + 2] * sign;
      const an = Math.sqrt(ax * ax + ay * ay + az * az), dev = Math.abs(an - 1), k1 = an <= 0.3 ? 0 : dev < rej ? 1 : Math.max(0, 1 - (dev - rej) / rej);
      if (k1 > 0) {
        const m = k1 / an, ex = (ay * r22 - az * r21) * m, ey = (az * r20 - ax * r22) * m, ez = (ax * r21 - ay * r20) * m;
        bx += KI * ex * dt; by += KI * ey * dt; bz += KI * ez * dt;
        gx += KP * ex + bx; gy += KP * ey + by; gz += KP * ez + bz;
      }
      const hd = 0.5 * dt, a = q0 + (-q1 * gx - q2 * gy - q3 * gz) * hd, b = q1 + (q0 * gx + q2 * gz - q3 * gy) * hd, c = q2 + (q0 * gy - q1 * gz + q3 * gx) * hd, d = q3 + (q0 * gz + q1 * gy - q2 * gx) * hd;
      const qn = 1 / Math.sqrt(a * a + b * b + c * c + d * d);
      q0 = a * qn; q1 = b * qn; q2 = c * qn; q3 = d * qn;
      up[j] = 2 * (q1 * q3 - q0 * q2); up[j + 1] = 2 * (q2 * q3 + q0 * q1); up[j + 2] = 1 - 2 * (q1 * q1 + q2 * q2);
      const s0 = 2 * (q1 * q2 - q0 * q3), s1 = 1 - 2 * (q1 * q1 + q3 * q3), s2 = up[j + 1];
      const cx = s1 * nz[i] - s2 * ny[i], cy = s2 * nx[i] - s0 * nz[i], cz = s0 * ny[i] - s1 * nx[i], h = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
      fx[i] = cx / h; fy[i] = cy / h; fz[i] = cz / h;
    }
    for (let i = 0; i < n; i++) { vel[0][i] = v[i] * fx[i]; vel[1][i] = v[i] * fy[i]; vel[2][i] = v[i] * fz[i]; }
    const mx = box(vel[0], W), my = box(vel[1], W), sm = vel.map((x) => box(x, S));
    for (let i = 0; i < n; i++) {
      const h = Math.sqrt(mx[i] * mx[i] + my[i] * my[i]) || 1, c = mx[i] / h, q = my[i] / h, ca = Math.sqrt(1 - sa[i] * sa[i]);
      nx[i] = sa[i] * c; ny[i] = sa[i] * q; nz[i] = ca;
      if (pass === PASSES - 1) psi[i] = Math.atan2(fy[i] * c - fx[i] * q, (fx[i] * c + fy[i] * q) * ca - fz[i] * sa[i]);
    }
    for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) { const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1); turn[c][i] = (sm[c][b] - sm[c][a]) / ((b - a) * dt * G); }
  }
  const yaw = F();
  for (let j = 0; j < 3 * n; j += 3) {
    yaw[j / 3] = gyr[j] * up[j] + gyr[j + 1] * up[j + 1] + gyr[j + 2] * up[j + 2];
    const x = up[j] + prev[j], y = up[j + 1] + prev[j + 1], z = up[j + 2] + prev[j + 2], h = Math.sqrt(x * x + y * y + z * z) || 1;
    prev[j] = x / h; prev[j + 1] = y / h; prev[j + 2] = z / h;
  }
  return { up: prev, yaw: box(yaw, S), psi };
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
      const n = (b - a) >> 1, acc = new Float64Array(3 * n), gyr = new Float64Array(3 * n), tm = new Float64Array(n), R = d.cal.R, bias = d.cal.gyroBias, { raw } = d, hA = ACC_LSB_G / 2, hG = GYR_LSB_DPS / 2;
      for (let i = 0; i < n; i++) {      // pairs of samples: half the work, less vibration
        const j = a + 2 * i, k = 6 * j;
        const x = (raw[k] + raw[k + 6]) * hA, y = (raw[k + 1] + raw[k + 7]) * hA, z = (raw[k + 2] + raw[k + 8]) * hA;
        const u = (raw[k + 3] + raw[k + 9]) * hG - bias[0], v = (raw[k + 4] + raw[k + 10]) * hG - bias[1], w = (raw[k + 5] + raw[k + 11]) * hG - bias[2];
        for (let c = 0; c < 3; c++) { acc[3 * i + c] = R[c][0] * x + R[c][1] * y + R[c][2] * z; gyr[3 * i + c] = R[c][0] * u + R[c][1] * v + R[c][2] * w; }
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
      const r = edgeAndFlex([p.up[3 * i], p.up[3 * i + 1], p.up[3 * i + 2]], p.sa[i], p.psi[i]);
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
