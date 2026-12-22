// Sensor-to-boot calibration.
//
// The XIAO can be strapped to the boot at any angle, so the raw IMU axes (S frame)
// are NOT aligned with the ski. We estimate the rotation R (3x3, rows = boot axes
// expressed in S) that maps a sensor vector to the boot frame B:
//     v_B = R * v_S        B: x forward along the ski, y left, z up (right-handed)
//
// Procedure (guided in the web app):
//  1. STATIC   - stand still on flat ground, skis flat, ~3 s:
//                gyro bias = mean gyro;  z_B = normalize(mean accel)   (gravity / "up")
//  2. ROLL     - rock the boot left/right onto its edges several times (rotation about
//                the ski's long axis). PCA of the gyro vectors -> dominant rotation axis
//                -> projected onto the plane orthogonal to z_B -> +/- x_B.
//  3. PITCH    - lift the ski tip (heel stays down) and lower it again. The sign of the
//                integrated rotation about y_B tells whether x_B points to the tip.
//     (Gravity alone fixes only z_B: it cannot tell where the ski points and gives no
//      yaw reference - steps 2 and 3 are required.)
//  4. SIDE     - lift/shake ONE named foot; the sensor with more motion energy is that foot.
//
// Quality metrics are returned for every step so the UI can ask to repeat it.

import { v3, m3, eigSym3, DEG } from './math3d.js';

/** @typedef {{acc:number[], gyr:number[]}} Sample  acc in g, gyr in deg/s (sensor frame) */

export function staticStep(samples) {
  if (samples.length < 50) return { ok: false, reason: 'too few samples' };
  const acc = samples.map((s) => s.acc);
  const gyr = samples.map((s) => s.gyr);
  const bias = v3.mean(gyr);
  const a = v3.mean(acc);
  const g = v3.norm(a);
  // stillness check
  const gyrStd = Math.sqrt(gyr.reduce((s, w) => s + v3.norm(v3.sub(w, bias)) ** 2, 0) / gyr.length);
  const accStd = Math.sqrt(acc.reduce((s, x) => s + v3.norm(v3.sub(x, a)) ** 2, 0) / acc.length);
  const ok = gyrStd < 2.0 && accStd < 0.03 && Math.abs(g - 1) < 0.08;
  return {
    ok,
    reason: ok ? '' : `not still enough (gyro std ${gyrStd.toFixed(2)} dps, acc std ${accStd.toFixed(3)} g, |a| ${g.toFixed(3)} g)`,
    gyroBias: bias,
    up: v3.normalize(a),
    accNorm: g,
    gyrStd,
    accStd,
  };
}

/** Dominant rotation axis of gyro samples (bias removed) via PCA of w w^T. */
export function rotationAxisPCA(gyrSamples, bias = [0, 0, 0], minRate = 15) {
  const c = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let n = 0;
  for (const w0 of gyrSamples) {
    const w = v3.sub(w0, bias);
    if (v3.norm(w) < minRate) continue; // ignore near-still samples
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) c[i][j] += w[i] * w[j];
    n++;
  }
  if (n < 20) return { ok: false, reason: 'not enough rotation', n };
  const e = eigSym3(c);
  const ratio = e.values[0] / Math.max(e.values[1], 1e-9); // how "single-axis" the motion was
  return { ok: ratio > 4, axis: e.vectors[0], ratio, n, reason: ratio > 4 ? '' : 'rotation not about one axis' };
}

/** Builds R from up (z_B) and a candidate forward axis (any sign), all in sensor frame. */
export function frameFromUpForward(up, fwdCandidate) {
  const z = v3.normalize(up);
  // remove the vertical component -> horizontal forward
  let x = v3.normalize(v3.sub(fwdCandidate, v3.scale(z, v3.dot(fwdCandidate, z))));
  const y = v3.cross(z, x);
  return [x, y, z];
}

export function rollStep(samples, staticRes) {
  const pca = rotationAxisPCA(samples.map((s) => s.gyr), staticRes.gyroBias);
  if (!pca.ok) return { ok: false, reason: pca.reason, ratio: pca.ratio };
  // angle between the roll axis and the horizontal plane: should be small
  const tiltDeg = Math.asin(Math.min(1, Math.abs(v3.dot(pca.axis, staticRes.up)))) * DEG;
  const R = frameFromUpForward(staticRes.up, pca.axis);
  return { ok: tiltDeg < 30, reason: tiltDeg < 30 ? '' : `roll axis ${tiltDeg.toFixed(0)} deg off horizontal`, R, ratio: pca.ratio, tiltDeg };
}

/** Integrated rotation (deg) about boot y during the tip-lift. Tip up => negative about +y. */
export function pitchSign(samples, R, bias, dt) {
  let angle = 0, maxAbs = 0;
  for (const s of samples) {
    const w = m3.mulVec(R, v3.sub(s.gyr, bias));
    // use only the "up" half of the motion: track the peak excursion
    angle += w[1] * dt;
    if (Math.abs(angle) > Math.abs(maxAbs)) maxAbs = angle;
  }
  return maxAbs; // deg
}

export function pitchStep(samples, rollRes, staticRes, dt) {
  const peak = pitchSign(samples, rollRes.R, staticRes.gyroBias, dt);
  if (Math.abs(peak) < 8) return { ok: false, reason: `tip lift too small (${peak.toFixed(1)} deg)` };
  let R = rollRes.R;
  // Tip up must be a negative rotation about +y (x fwd, y left, z up). If positive, the
  // candidate x points to the tail: rotate the frame 180 deg about z.
  const flipped = peak > 0;
  if (flipped) R = [v3.scale(R[0], -1), v3.scale(R[1], -1), R[2]];
  return { ok: true, R, peakDeg: flipped ? -peak : peak, flipped };
}

/** Motion energy for left/right assignment (gyro magnitude above bias). */
export function motionEnergy(samples, bias = [0, 0, 0]) {
  let e = 0;
  for (const s of samples) e += v3.norm(v3.sub(s.gyr, bias)) ** 2;
  return e / Math.max(samples.length, 1);
}

/** Which of two devices moved: returns {moved: 0|1, ratio}. */
export function sideStep(samplesA, samplesB, biasA, biasB) {
  const ea = motionEnergy(samplesA, biasA), eb = motionEnergy(samplesB, biasB);
  const ratio = Math.max(ea, eb) / Math.max(Math.min(ea, eb), 1e-6);
  return { ok: ratio > 3, moved: ea > eb ? 0 : 1, ratio, reason: ratio > 3 ? '' : 'both sensors moved similarly' };
}

export function isRotation(R, tol = 1e-3) {
  const rt = m3.mul(R, m3.transpose(R));
  const err = Math.abs(rt[0][0] - 1) + Math.abs(rt[1][1] - 1) + Math.abs(rt[2][2] - 1) +
    Math.abs(rt[0][1]) + Math.abs(rt[0][2]) + Math.abs(rt[1][2]);
  return err < tol && m3.det(R) > 0;
}

/** Serialises a calibration into a 64-byte blob for the device (CAL_WRITE). */
export function packCalibration({ R, gyroBias, side }) {
  const buf = new ArrayBuffer(64);
  const dv = new DataView(buf);
  dv.setUint8(0, 1); // blob version
  dv.setUint8(1, side || 0);
  let o = 4;
  for (const row of R) for (const v of row) { dv.setFloat32(o, v, true); o += 4; }
  for (const v of gyroBias) { dv.setFloat32(o, v, true); o += 4; }
  dv.setUint32(60, Math.floor(Date.now() / 1000), true);
  return new Uint8Array(buf);
}

export function unpackCalibration(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint8(0) !== 1) return null;
  const R = [];
  let o = 4;
  for (let i = 0; i < 3; i++) { const r = []; for (let j = 0; j < 3; j++) { r.push(dv.getFloat32(o, true)); o += 4; } R.push(r); }
  const gyroBias = [];
  for (let i = 0; i < 3; i++) { gyroBias.push(dv.getFloat32(o, true)); o += 4; }
  return { R, gyroBias, side: dv.getUint8(1), time: dv.getUint32(60, true) };
}

/**
 * EXPERIMENTAL - architecture for automatic in-run calibration.
 * While skiing, the dominant rotation of a boot during turn transitions is edging,
 * i.e. rotation about the ski's long axis. Accumulating the gyro covariance over many
 * turns (PCA) gives x_B; long-term mean acceleration during straight gliding gives z_B
 * (slope-normal, not true vertical - corrected by the static calibration if available).
 * The class only collects statistics and reports a candidate with a confidence; it is
 * not applied automatically in v0.1.
 */
export class AutoCalibrator {
  constructor() {
    this.cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    this.n = 0;
    this.accSum = [0, 0, 0];
    this.accN = 0;
  }
  push(accS, gyrS, bias = [0, 0, 0]) {
    const w = v3.sub(gyrS, bias);
    const r = v3.norm(w);
    if (r > 20 && r < 400) {
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) this.cov[i][j] += w[i] * w[j];
      this.n++;
    } else if (r < 5 && Math.abs(v3.norm(accS) - 1) < 0.05) {
      this.accSum = v3.add(this.accSum, accS);
      this.accN++;
    }
  }
  candidate() {
    if (this.n < 500 || this.accN < 200) return { ok: false, confidence: 0 };
    const e = eigSym3(this.cov);
    const up = v3.normalize(this.accSum);
    const R = frameFromUpForward(up, e.vectors[0]);
    const ratio = e.values[0] / Math.max(e.values[1], 1e-9);
    return { ok: ratio > 3, R, confidence: Math.min(1, (ratio - 1) / 9), signResolved: false };
  }
}
