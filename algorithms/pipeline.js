// Per-boot processing pipeline: raw protocol samples -> calibrated boot-frame
// signals -> orientation (Mahony) -> edge angle.
//
// UI-independent: used by the web app and by the Node tests; portable to a native app.

import { m3, v3, RAD, DEG } from './math3d.js';
import { Mahony } from './ahrs.js';

export const ACC_LSB_G = 0.000244;   // +-8 g
export const GYR_LSB_DPS = 0.035;    // +-1000 dps

export function rawToUnits(s) {
  return {
    acc: [s[0] * ACC_LSB_G, s[1] * ACC_LSB_G, s[2] * ACC_LSB_G],
    gyr: [s[3] * GYR_LSB_DPS, s[4] * GYR_LSB_DPS, s[5] * GYR_LSB_DPS],
  };
}

export class BootProcessor {
  /** @param {{R:number[][], gyroBias:number[]}|null} cal */
  constructor(cal = null, ahrsOpts = {}) {
    this.setCalibration(cal);
    this.ahrs = new Mahony(ahrsOpts);
    this.lastT = null;
  }

  setCalibration(cal) {
    this.R = cal?.R ?? m3.identity();
    this.bias = cal?.gyroBias ?? [0, 0, 0];
    this.calibrated = !!cal;
  }

  reset() {
    this.ahrs = new Mahony({ kp: this.ahrs.kp, ki: this.ahrs.ki, accRejectG: this.ahrs.accRejectG });
    this.lastT = null;
  }

  /**
   * @param {number} tMs   sample time (ms, any monotonic timeline)
   * @param {number[]} acc sensor frame, g
   * @param {number[]} gyr sensor frame, deg/s
   */
  push(tMs, acc, gyr) {
    const accB = m3.mulVec(this.R, acc);
    const gyrB = m3.mulVec(this.R, v3.sub(gyr, this.bias));
    let dt = this.lastT === null ? 0 : (tMs - this.lastT) / 1000;
    if (dt < 0 || dt > 0.2) dt = 0; // gap: do not integrate across it
    this.lastT = tMs;
    const q = this.ahrs.update(v3.scale(gyrB, RAD), accB, dt);
    const e = this.ahrs.euler();
    // the vertical in boot axes: third row of the attitude matrix
    const zx = 2 * (q[1] * q[3] - q[0] * q[2]), zy = 2 * (q[2] * q[3] + q[0] * q[1]), zz = 1 - 2 * (q[1] * q[1] + q[2] * q[2]);
    return {
      t: tMs,
      q,
      roll: e.roll * DEG,     // > 0: right edge down (tilted to the right)
      pitch: e.pitch * DEG,   // > 0: tip down
      accB,
      gyrB,
      g: v3.norm(accB),
      // rotation about the vertical, deg/s (+ = to the left)
      yawRate: zx * gyrB[0] + zy * gyrB[1] + zz * gyrB[2],
      // vertical part of the acceleration, g: 1 at rest, about 0 in the air
      up: zx * accB[0] + zy * accB[1] + zz * accB[2],
      // cosine of the lean of the boot from the vertical: 1 upright, 0 on its side, -1 upside down
      stand: zz,
    };
  }
}
