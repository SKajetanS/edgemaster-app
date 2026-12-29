// Jumps and spins from two boots. UI-free.
// EXPERIMENTAL: limits set on seven recordings of one person (27 and 28 Dec 2026), of which one
// jump and one jump with a rotation were confirmed by the skier (docs/PROJECT_STATE.md).
//
//  * jump - both boots lose the snow: the shaking stops AND nothing presses from below (vertical
//           part of the acceleration well below 1 g), then the landing shakes them again. Soft snow
//           is also quiet and a quick unweighting also has little force, so no sign is enough alone.
//  * spin - both boots turn about the vertical in one direction, further than in a turn on skis.
//
// The time in the air is that of the boots, good to about 0.1 s. The length is that time multiplied
// by the speed of the phone. With one sensor a lifted ski would look like a jump: no result then.

const STEP = 10, HALF = 50;                  // ms: grid, half width of the averages
const QUIET = 0.35, MIN_QUIET = 8, JOIN = 3; // g between samples; grid steps
const SHAKE = 0.6, HIT_G = 2.8;              // landing: shaking (g between samples) and largest value (g)
const MIN_AIR = 0.3, MIN_LOST = 0.35;        // s in the air; s * g of missing support (jumps so far 0.52 and more, other hops 0.23 and less)
const MIN_V = 8 / 3.6;                       // m/s
const SPIN_RATE = 45, SPIN_PAUSE = 40;       // deg/s that still counts as turning on; grid steps below it
const AIR_SPIN = 80, SNOW_SPIN = 250, MAX_SPIN_S = 6;   // deg turned in the air / on the snow, s

/** Boot on the common grid: shaking, support from below, largest acceleration, rotation so far. */
function onGrid({ t, raw, up, yaw }, lsb, t0, n) {
  const N = t.length, vib = new Float32Array(n).fill(9), sup = new Float32Array(n).fill(1), top = new Float32Array(n), rot = new Float64Array(n);
  const cu = new Float64Array(N + 1), cq = new Float64Array(N + 1), cy = new Float64Array(N + 1), big = new Float32Array(N), k2 = lsb * lsb;
  for (let i = 0; i < N; i++) {
    const p = i * 6, x = raw[p], y = raw[p + 1], z = raw[p + 2], dt = i ? t[i] - t[i - 1] : 0, hole = dt > 40;
    const q = i && !hole ? (x - raw[p - 6]) ** 2 + (y - raw[p - 5]) ** 2 + (z - raw[p - 4]) ** 2 : 0;
    big[i] = (x * x + y * y + z * z) * k2;
    cq[i + 1] = cq[i] + (q * k2) / 2 + (hole ? 1e3 : 0);        // a hole in the samples is never quiet
    cu[i + 1] = cu[i] + up[i];
    cy[i + 1] = cy[i] + (hole ? 0 : (yaw[i] * dt) / 1000);
  }
  for (let g = 0, a = 0, b = 0; g < n; g++) {
    const c = t0 + g * STEP;
    while (a < N && t[a] < c - HALF) a++;
    while (b < N && t[b] < c + HALF) b++;
    rot[g] = cy[Math.min(N, (a + b) >> 1)];
    if (b - a < 5) continue;
    vib[g] = Math.sqrt((cq[b] - cq[a]) / (b - a));
    sup[g] = (cu[b] - cu[a]) / (b - a);
    let m = 0;
    for (let i = a; i < b; i++) if (big[i] > m) m = big[i];
    top[g] = Math.sqrt(m);
  }
  return { vib, sup, top, rot };
}

/**
 * @param {{t:ArrayLike<number>, raw:Int16Array, up:ArrayLike<number>, yaw:ArrayLike<number>}[]} boots
 *   both boots on one time line; up = vertical part of the acceleration (g, 1 at rest), yaw in deg/s
 * @param {object|null} track   analyzeTrack()
 * @param {{t0:number, t1:number}[]} exclude  parts that are not skiing, notSkiing()
 * @param {number} lsb          g per unit of raw
 * @returns {{kind:'jump'|'spin', t0, t1, air, lost, landed, turn, spun, hit, speed, length}[]|null}
 *   times in ms; air in s; turns in deg, + = to the left, turn = whole rotation with the part on the
 *   snow, landed = the part of it done at the landing; hit = largest acceleration at the landing, g; speed in m/s and length in m or null
 */
export function findTricks(boots, track, exclude, lsb) {
  if (boots.length !== 2 || boots.some((b) => b.t.length < 200)) return null;
  const t0 = Math.max(...boots.map((b) => b.t[0])), t1 = Math.min(...boots.map((b) => b.t[b.t.length - 1])), n = Math.floor((t1 - t0) / STEP);
  if (n < 300) return [];
  const [A, B] = boots.map((b) => onGrid(b, lsb, t0, n));
  const time = (g) => t0 + g * STEP, skiing = (t) => !exclude.some((x) => t >= x.t0 && t <= x.t1);
  const speed = (t) => { if (!track) return null; const { pts } = track, p = pts[Math.round((t - pts[0].t) / 1000)]; return p?.ok ? p.v : null; };
  const support = (g) => (A.sup[g] + B.sup[g]) / 2, shake = (g) => Math.max(A.vib[g], B.vib[g]), both = (g) => Math.min(A.vib[g], B.vib[g]);
  const rate = (F, g) => { const a = Math.max(0, g - 10), b = Math.min(n - 1, g + 10); return (F.rot[b] - F.rot[a]) / (((b - a) * STEP) / 1000); };
  /** Rotation of the slower boot between two places, 0 when they turn against each other. */
  const turned = (a, b) => { const p = A.rot[b] - A.rot[a], q = B.rot[b] - B.rot[a]; return p * q <= 0 ? 0 : Math.abs(p) < Math.abs(q) ? p : q; };
  const mean = (a, b) => (A.rot[b] - A.rot[a] + B.rot[b] - B.rot[a]) / 2;
  /** The whole rotation around [a, b] in the direction `s`. */
  const whole = (a, b, s) => {
    const on = (g) => s * ((rate(A, g) + rate(B, g)) / 2) > SPIN_RATE, most = (MAX_SPIN_S * 1000) / STEP;
    let i = a, j = b;
    for (let g = a, off = 0; g > 0 && off < SPIN_PAUSE && b - g < most; g--) if (on(g)) { i = g; off = 0; } else off++;
    for (let g = b, off = 0; g < n - 1 && off < SPIN_PAUSE && g - i < most; g++) if (on(g)) { j = g; off = 0; } else off++;
    return [i, j];
  };
  const out = [];

  // ---- jumps
  const calm = [];
  for (let g = 0, a = -1, last = 0; g <= n; g++) {
    if (g < n && shake(g) < QUIET) { if (a < 0) a = g; last = g; } else if (a >= 0 && (g === n || g - last > JOIN)) { if (last - a + 1 >= MIN_QUIET) calm.push([a, last]); a = -1; }
  }
  let free = 0;
  for (const [c0, c1] of calm) {
    if (c0 < free) continue;
    let low = 0;
    for (let g = c0; g <= c1; g++) low += support(g) / (c1 - c0 + 1);
    if (low > 0.6) continue;                        // quiet, but standing on something
    let a = c0, b = c1;
    while (a > 0 && c0 - a < 60 && support(a - 1) < 0.8) a--;
    while (b < n - 1 && b - c1 < 50 && both(b) < SHAKE) b++;         // both skis are down
    b = Math.min(n - 1, b + 4);                     // the average sees the landing before it happens
    const air = ((b - a) * STEP) / 1000;
    let lost = 0, hit = 0;
    for (let g = a; g <= b; g++) lost += (Math.max(0, 1 - support(g)) * STEP) / 1000;
    for (let g = b; g < Math.min(n, b + 25); g++) hit = Math.max(hit, A.top[g], B.top[g]);
    const v = speed(time(a)), airTurn = mean(a, b), spun = Math.abs(turned(a, b)) >= AIR_SPIN;
    if (air < MIN_AIR || air > 3 || hit < HIT_G || lost < 0.65 * air || (!spun && lost < MIN_LOST) || (v !== null && v < MIN_V) || !skiing(time(a))) continue;
    let turn = airTurn, landed = airTurn, end = b;
    if (spun) { const [i, j] = whole(a, b, Math.sign(airTurn)); turn = mean(i, j); landed = mean(i, b); end = j; }
    out.push({ kind: 'jump', t0: time(a), t1: time(end), air, lost, landed, turn, spun, hit, speed: v, length: v === null ? null : v * air });
    free = b;
  }

  // ---- spins on the snow
  for (let g = 0; g < n; g += 10) {
    const p = rate(A, g), q = rate(B, g);
    if (p * q <= 0 || Math.min(Math.abs(p), Math.abs(q)) < SPIN_RATE) continue;
    const [i, j] = whole(g, g, Math.sign(p)), turn = turned(i, j), v = speed(time(i));
    if (Math.abs(turn) >= SNOW_SPIN && (v === null || v >= MIN_V) && skiing(time(i)) && !out.some((x) => x.t0 <= time(j) && x.t1 >= time(i)))
      out.push({ kind: 'spin', t0: time(i), t1: time(j), air: 0, lost: 0, landed: 0, turn: mean(i, j), spun: true, hit: 0, speed: v, length: null });
    g = Math.max(g, j - (j % 10));
  }
  return out.sort((x, y) => x.t0 - y.t0);
}
