// What is different on a snowboard. UI-free.
// EXPERIMENTAL: written without a single recording from a snowboard. Everything here is checked on
// computed movements only (simrun.js), so every limit is a guess until somebody rides with it.
//
//  * Axes: the calibration is done strapped in, by rocking the BOARD onto its edges and lifting its
//    nose. x is then the long axis of the board (+ = nose), as it is the long axis of the ski, and
//    roll is the tilt of the board: turns, edge angles and radii need no other formulas and the
//    angles of the bindings need not be known. Nose = the end under the usual front foot.
//  * Toes and heels: regular (left foot in front) has the toes on the right, goofy on the left. The
//    edge is certain also when riding switch (tail first), left and right are not: then tilting the
//    board to "its" right turns the rider to the left. So turns are counted by edge.
//  * Switch: riding nose first the rotation goes to the side of the tilt, tail first against it.
//  * A soft boot bends at the ankle, mostly towards the toes. The sensor on the boot sees the board
//    and the ankle together, so the angle on the toe edge is probably read too large.
const RAD = Math.PI / 180;
const MIN_YAW = 8;               // deg/s: slower is side-slipping, which says nothing about the direction
const FLIP_MS = 1400, STEP = 20, MIN_FLIP = 100;   // window and least rotation (deg) of a half turn between the two ways of riding
const MIN_RIDE_MS = 3000;        // a shorter change of direction is taken for scatter

/** Side of the board (seen from above, nose first) where the toes are. */
export const toeSide = (stance) => (stance === 'goofy' ? 'left' : 'right');
/** The nose is the end under the front foot: with the other foot in front the axes of a stored calibration turn round. */
export function forStance(c, stance) {
  const goofy = stance === 'goofy';
  if (!c?.board || !!c.goofy === goofy) return c;
  return { ...c, goofy, R: [c.R[0].map((x) => -x), c.R[1].map((x) => -x), c.R[2]] };
}
const edgeOf = (x) => Math.max(x.maxEdgeL ?? 0, x.maxEdgeR ?? 0);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/** Mean rotation (deg/s, + = left) of the feet between two times. */
function meanYaw(feet, a, b) {
  let s = 0, n = 0;
  for (const { t, yaw } of feet) {
    let lo = 0, hi = t.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < a) lo = m + 1; else hi = m; }
    for (let i = lo; i < t.length && t[i] <= b; i++) { s += yaw[i]; n++; }
  }
  return n > 10 ? s / n : NaN;
}

/**
 * Adds edge ('toe' | 'heel') and tailFirst (true | false | null = not clear) to the turns.
 * @param {object[]} turns  analyzeSession().turns, dir = side the board is tilted to
 * @param {{t:ArrayLike<number>, yaw:ArrayLike<number>}[]} feet  rotation about the vertical, deg/s
 * @returns {{t0:number, t1:number}[]} parts ridden switch
 */
export function boardTurns(turns, feet, stance) {
  const toe = toeSide(stance);
  const way = turns.map((x) => {
    x.edge = x.dir === toe ? 'toe' : 'heel';
    const w = meanYaw(feet, x.tStart, x.tEnd);
    return Number.isFinite(w) && Math.abs(w) >= MIN_YAW ? (w > 0) === (x.dir === 'right') : null;   // true: against the tilt
  });
  // one odd turn between others is scatter: the majority of the nearest clear ones decides
  const clear = turns.map((x, i) => i).filter((i) => way[i] !== null);
  const out = [];
  turns.forEach((x, i) => {
    const near = clear.filter((k) => Math.abs(turns[k].tStart - x.tStart) < 15000).sort((a, b) => Math.abs(a - i) - Math.abs(b - i)).slice(0, 3);
    x.tailFirst = way[i] === null || !near.length ? null : 2 * near.filter((k) => way[k]).length > near.length;
  });
  for (const x of turns) {
    if (x.tailFirst === null) continue;
    const p = out[out.length - 1];
    if (p && p.sw === x.tailFirst) p.t1 = x.tEnd; else out.push({ sw: x.tailFirst, t0: x.tStart, t1: x.tEnd });
  }
  return out.filter((p) => p.sw && p.t1 - p.t0 >= MIN_RIDE_MS).map(({ t0, t1 }) => ({ t0, t1 }));
}

/** Numbers of a ride for the list of results; lag: ms, + = the back foot changes the edge later. */
export function boardSummary(turns, summary, stance) {
  const toe = turns.filter((x) => x.edge === 'toe'), heel = turns.filter((x) => x.edge === 'heel'), clear = turns.filter((x) => x.tailFirst !== null);
  const a = mean(toe.map(edgeOf)), b = mean(heel.map(edgeOf));
  return {
    toeTurns: toe.length, heelTurns: heel.length,
    maxToe: Math.max(0, ...toe.map(edgeOf)), maxHeel: Math.max(0, ...heel.map(edgeOf)),
    edgeSymmetry: a + b ? (200 * (a - b)) / (a + b) : NaN,                       // %, + = more on the toes
    backLagMs: stance === 'goofy' ? -summary.meanEdgeLagMs : summary.meanEdgeLagMs,
    switchShare: clear.length ? (100 * clear.filter((x) => x.tailFirst).length) / clear.length : NaN,
  };
}

/**
 * The half turns between riding nose first and tail first. The path is computed from the rotation
 * of the feet, and here the board turns but the way does not: this part is taken out of `yaw`.
 * @returns {{yaw: Float32Array[], heading: (t:number) => number}} yaw per foot without the half
 *   turns; heading: direction of the nose from the direction of travel, rad
 */
export function wayWithoutFlips(feet, parts) {
  const yaw = feet.map((f) => Float32Array.from(f.yaw)), flips = [];
  const t0 = Math.min(...feet.map((f) => f.t[0])), n = Math.max(0, Math.ceil((Math.max(...feet.map((f) => f.t[f.t.length - 1])) - t0) / STEP)) + 1;
  const sum = new Float64Array(n), cnt = new Uint16Array(n), cum = new Float64Array(n + 1);
  if (parts.length) {
    feet.forEach((f) => { for (let i = 0; i < f.t.length; i++) { const k = Math.floor((f.t[i] - t0) / STEP); sum[k] += f.yaw[i]; cnt[k]++; } });
    for (let k = 0; k < n; k++) cum[k + 1] = cum[k] + (cnt[k] ? (sum[k] / cnt[k]) * (STEP / 1000) : 0);
  }
  const W = Math.round(FLIP_MS / STEP);
  for (const p of parts) for (const [at, on] of [[p.t0, true], [p.t1, false]]) {
    let best = 0, k0 = 0;
    // the edge often changes within the half turn, so a little of the turns on both sides is searched too
    for (let k = Math.max(0, Math.round((at - t0 - 5000) / STEP)); k + W <= Math.min(n, (at - t0 + 5000) / STEP); k++) { const d = cum[k + W] - cum[k]; if (Math.abs(d) > Math.abs(best)) { best = d; k0 = k; } }
    const a = t0 + k0 * STEP, b = a + FLIP_MS;
    if (Math.abs(best) < MIN_FLIP) { flips.push({ a: at, b: at, on, dir: 1 }); continue; }     // stopped, or jumped: no slow half turn
    const dir = Math.sign(best), size = 180 / Math.abs(best);
    flips.push({ a, b, on, dir });
    feet.forEach((f, j) => { for (let i = 0; i < f.t.length; i++) if (f.t[i] >= a && f.t[i] < b) yaw[j][i] = f.yaw[i] * (1 - size); });
  }
  flips.sort((x, y) => x.a - y.a);
  const heading = (t) => {
    let h = 0;
    for (const f of flips) {
      if (t < f.a) break;
      const k = f.b > f.a ? Math.min(1, (t - f.a) / (f.b - f.a)) : 1;
      h = f.on ? f.dir * 180 * k : t >= f.b ? 0 : h + f.dir * 180 * k;
    }
    return h * RAD;
  };
  return { yaw, heading };
}
