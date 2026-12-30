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
//  3. PITCH    - lift the ski tip (heel stays down) and lower it again. The end of the ski
//                axis that rises against gravity is the tip.
//     (Gravity alone fixes only z_B: it cannot tell where the ski points and gives no
//      yaw reference - steps 2 and 3 are required.)
//  On a snowboard the same steps are done strapped in, with the board: rock it onto the toe and the
//  heel edge, lift its nose. x_B is then the long axis of the board (snowboard.js).
//  4. SIDE     - lift/shake ONE named foot; the sensor with more motion energy is that foot.
//
// Quality metrics are returned for every step so the UI can ask to repeat it.

import { v3, m3, eigSym3, DEG } from './math3d.js';

/** @typedef {{acc:number[], gyr:number[]}} Sample  acc in g, gyr in deg/s (sensor frame) */

export function staticStep(samples) {
  if (samples.length < 50) return { ok: false, reason: 'za mało danych z czujnika' };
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
    reason: ok ? '' : `za dużo ruchu (${gyrStd.toFixed(1)} °/s, ${accStd.toFixed(3)} g, |a| ${g.toFixed(2)} g)`,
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
  if (n < 20) return { ok: false, reason: 'za mało ruchu', n };
  const e = eigSym3(c);
  const ratio = e.values[0] / Math.max(e.values[1], 1e-9); // how "single-axis" the motion was
  return { ok: ratio > 4, axis: e.vectors[0], ratio, n, reason: ratio > 4 ? '' : 'ruch nie był wokół jednej osi' };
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
  return { ok: tiltDeg < 30, reason: tiltDeg < 30 ? '' : `oś kołysania odchylona o ${tiltDeg.toFixed(0)}° od poziomu`, R, ratio: pca.ratio, tiltDeg };
}

/** Largest tilt (deg) of the boot x axis out of the horizontal, both ways, from gravity averaged
 *  over 1/4 s. Compared with integrating the gyroscope it needs no sample times and does not
 *  depend on whether the movement began before the capture (both gave a reversed ski). */
export function axisTilt(samples, R, win = 26) {
  let up = 0, down = 0;
  for (let i = 0; i + win <= samples.length; i += win / 2) {
    const a = m3.mulVec(R, v3.mean(samples.slice(i, i + win).map((s) => s.acc)));
    const n = v3.norm(a);
    if (Math.abs(n - 1) > 0.15) continue;      // knocked or swung: not gravity alone
    const deg = Math.asin(Math.max(-1, Math.min(1, a[0] / n))) * DEG;
    up = Math.max(up, deg); down = Math.max(down, -deg);
  }
  return { up, down };
}

export function pitchStep(samples, rollRes) {
  const { up, down } = axisTilt(samples, rollRes.R);
  const peak = Math.max(up, down), other = Math.min(up, down);
  if (peak < 8) return { ok: false, reason: `dziób uniesiony za mało (${peak.toFixed(0)}°, potrzeba co najmniej 8°)` };
  if (other > peak / 1.5) return { ok: false, reason: `ruch w obie strony (${up.toFixed(0)}° i ${down.toFixed(0)}°), unieś tylko dziób` };
  // The raised end is the tip. If that is the end -x points to, rotate the frame 180 deg about z.
  const flipped = down > up;
  const [x, y, z] = rollRes.R;
  return { ok: true, R: flipped ? [v3.scale(x, -1), v3.scale(y, -1), z] : rollRes.R, peakDeg: peak, flipped };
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
  return { ok: ratio > 3, moved: ea > eb ? 0 : 1, ratio, reason: ratio > 3 ? '' : 'oba czujniki ruszały się podobnie' };
}

export function isRotation(R, tol = 1e-3) {
  const rt = m3.mul(R, m3.transpose(R));
  const err = Math.abs(rt[0][0] - 1) + Math.abs(rt[1][1] - 1) + Math.abs(rt[2][2] - 1) +
    Math.abs(rt[0][1]) + Math.abs(rt[0][2]) + Math.abs(rt[1][2]);
  return err < tol && m3.det(R) > 0;
}

/** Serialises a calibration into a 64-byte blob for the device (CAL_WRITE). board: the axes are
 *  those of a snowboard, not of a ski (byte 2, zero in older blobs), goofy: its nose is the end under the right foot (byte 3). */
export function packCalibration({ R, gyroBias, side, board = false, goofy = false }) {
  const buf = new ArrayBuffer(64);
  const dv = new DataView(buf);
  dv.setUint8(0, 1); // blob version
  dv.setUint8(1, side || 0);
  dv.setUint8(2, board ? 1 : 0);
  dv.setUint8(3, goofy ? 1 : 0);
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
  return { R, gyroBias, side: dv.getUint8(1), board: dv.getUint8(2) === 1, goofy: dv.getUint8(3) === 1, time: dv.getUint32(60, true) };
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
