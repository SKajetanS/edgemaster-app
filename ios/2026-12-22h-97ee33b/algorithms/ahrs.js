// Mahony complementary filter (6-axis: accelerometer + gyroscope).
//
// Input in the BOOT frame (after calibration): x forward along the ski, y to the
// left, z up. Gyro in rad/s, accelerometer in g (specific force, +1 g up at rest).
// The filter estimates roll and pitch from gravity; yaw is integrated gyro only and
// DRIFTS - with 6 axes there is no absolute heading reference (no magnetometer).
// Algorithms in this project therefore never rely on absolute yaw.

import { quat } from './math3d.js';

export class Mahony {
  /**
   * @param {object} o
   * @param {number} o.kp proportional gain (rad/s per unit error), default 1.0
   * @param {number} o.ki integral gain, default 0.02 (slow residual gyro bias)
   * @param {number} o.accRejectG accelerometer is down-weighted when | |a|-1 | exceeds this
   */
  constructor({ kp = 1.0, ki = 0.02, accRejectG = 0.25 } = {}) {
    this.kp = kp;
    this.ki = ki;
    this.accRejectG = accRejectG;
    this.q = quat.identity();
    this.bias = [0, 0, 0];
    this.initialized = false;
    this.elapsed = 0;          // s since init: a high gain is used for a fast start
  }

  /** Align roll/pitch with gravity from one accelerometer sample (yaw = 0). */
  initFromAccel(a) {
    const n = Math.hypot(a[0], a[1], a[2]);
    if (n < 0.5) return;
    const ax = a[0] / n, ay = a[1] / n, az = a[2] / n;
    const roll = Math.atan2(ay, az);
    const pitch = Math.atan2(-ax, Math.hypot(ay, az));
    const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2);
    const cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
    this.q = [cr * cp, sr * cp, cr * sp, -sr * sp];
    this.initialized = true;
  }

  /**
   * @param {number[]} g gyro rad/s (boot frame)
   * @param {number[]} a accel g (boot frame)
   * @param {number} dt seconds
   */
  update(g, a, dt) {
    if (!this.initialized) {
      // initialise only from a quasi-static sample: during a turn |a| != 1 g and the
      // accelerometer does not point along gravity
      if (Math.abs(Math.hypot(a[0], a[1], a[2]) - 1) > 0.1) return this.q;
      this.initFromAccel(a);
    }
    this.elapsed += dt;
    const kp = this.elapsed < 2 ? Math.max(this.kp, 5) : this.kp;
    let [q0, q1, q2, q3] = this.q;
    let gx = g[0], gy = g[1], gz = g[2];
    const an = Math.hypot(a[0], a[1], a[2]);
    // Down-weight the accelerometer during strong dynamic acceleration (turns!).
    let w = 0;
    if (an > 0.3) {
      const dev = Math.abs(an - 1);
      w = dev < this.accRejectG ? 1 : Math.max(0, 1 - (dev - this.accRejectG) / this.accRejectG);
    }
    if (w > 0) {
      const ax = a[0] / an, ay = a[1] / an, az = a[2] / an;
      // estimated gravity direction (world z) expressed in body frame
      const vx = 2 * (q1 * q3 - q0 * q2);
      const vy = 2 * (q0 * q1 + q2 * q3);
      const vz = q0 * q0 - q1 * q1 - q2 * q2 + q3 * q3;
      const ex = (ay * vz - az * vy) * w;
      const ey = (az * vx - ax * vz) * w;
      const ez = (ax * vy - ay * vx) * w;
      if (this.ki > 0) {
        this.bias[0] += this.ki * ex * dt;
        this.bias[1] += this.ki * ey * dt;
        this.bias[2] += this.ki * ez * dt;
      }
      gx += kp * ex + this.bias[0];
      gy += kp * ey + this.bias[1];
      gz += kp * ez + this.bias[2];
    }
    const hdt = 0.5 * dt;
    const nq0 = q0 + (-q1 * gx - q2 * gy - q3 * gz) * hdt;
    const nq1 = q1 + (q0 * gx + q2 * gz - q3 * gy) * hdt;
    const nq2 = q2 + (q0 * gy - q1 * gz + q3 * gx) * hdt;
    const nq3 = q3 + (q0 * gz + q1 * gy - q2 * gx) * hdt;
    this.q = quat.normalize([nq0, nq1, nq2, nq3]);
    return this.q;
  }

  /** roll/pitch/yaw in radians; roll > 0 = boot tilted with its left side up (rolled to the right). */
  euler() {
    return quat.toEuler(this.q);
  }
}
