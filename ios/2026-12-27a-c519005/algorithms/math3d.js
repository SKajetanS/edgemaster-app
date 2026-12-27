// Small vector / matrix / quaternion helpers (no dependencies).
// Conventions: vectors are [x, y, z]; matrices are row-major 3x3 arrays of rows;
// quaternions are [w, x, y, z] (Hamilton), rotating body -> world.

export const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  norm: (a) => Math.hypot(a[0], a[1], a[2]),
  normalize: (a) => {
    const n = Math.hypot(a[0], a[1], a[2]);
    return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
  },
  mean: (arr) => {
    const s = [0, 0, 0];
    for (const a of arr) { s[0] += a[0]; s[1] += a[1]; s[2] += a[2]; }
    const n = Math.max(arr.length, 1);
    return [s[0] / n, s[1] / n, s[2] / n];
  },
};

export const m3 = {
  identity: () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  mulVec: (m, v) => [v3.dot(m[0], v), v3.dot(m[1], v), v3.dot(m[2], v)],
  transpose: (m) => [[m[0][0], m[1][0], m[2][0]], [m[0][1], m[1][1], m[2][1]], [m[0][2], m[1][2], m[2][2]]],
  mul: (a, b) => {
    const bt = m3.transpose(b);
    return a.map((row) => bt.map((col) => v3.dot(row, col)));
  },
  det: (m) => v3.dot(m[0], v3.cross(m[1], m[2])),
};

/** Symmetric 3x3 eigen-decomposition (Jacobi). Returns {values, vectors} sorted descending;
 *  vectors[i] is the unit eigenvector for values[i]. */
export function eigSym3(a) {
  const m = a.map((r) => r.slice());
  let v = m3.identity();
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = Math.abs(m[0][1]) + Math.abs(m[0][2]) + Math.abs(m[1][2]);
    if (off < 1e-15) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(m[p][q]) < 1e-18) continue;
      const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) {
        const mkp = m[k][p], mkq = m[k][q];
        m[k][p] = c * mkp - s * mkq;
        m[k][q] = s * mkp + c * mkq;
      }
      for (let k = 0; k < 3; k++) {
        const mpk = m[p][k], mqk = m[q][k];
        m[p][k] = c * mpk - s * mqk;
        m[q][k] = s * mpk + c * mqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k][p], vkq = v[k][q];
        v[k][p] = c * vkp - s * vkq;
        v[k][q] = s * vkp + c * vkq;
      }
    }
  }
  const pairs = [0, 1, 2].map((i) => ({ value: m[i][i], vector: [v[0][i], v[1][i], v[2][i]] }));
  pairs.sort((x, y) => y.value - x.value);
  return { values: pairs.map((p) => p.value), vectors: pairs.map((p) => p.vector) };
}

export const quat = {
  identity: () => [1, 0, 0, 0],
  mul: (a, b) => [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ],
  conj: (q) => [q[0], -q[1], -q[2], -q[3]],
  normalize: (q) => {
    const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
    return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
  },
  /** rotate vector v (body) into world */
  rotate: (q, v) => {
    const p = quat.mul(quat.mul(q, [0, v[0], v[1], v[2]]), quat.conj(q));
    return [p[1], p[2], p[3]];
  },
  fromAxisAngle: (axis, angle) => {
    const a = v3.normalize(axis);
    const s = Math.sin(angle / 2);
    return [Math.cos(angle / 2), a[0] * s, a[1] * s, a[2] * s];
  },
  toMatrix: (q) => {
    const [w, x, y, z] = q;
    return [
      [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
      [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
      [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
    ];
  },
  /** Tait-Bryan ZYX: returns {roll, pitch, yaw} in radians (body x fwd, y left, z up). */
  toEuler: (q) => {
    const [w, x, y, z] = q;
    const roll = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
    const sp = 2 * (w * y - z * x);
    const pitch = Math.abs(sp) >= 1 ? Math.sign(sp) * Math.PI / 2 : Math.asin(sp);
    const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    return { roll, pitch, yaw };
  },
};

export const DEG = 180 / Math.PI;
export const RAD = Math.PI / 180;
