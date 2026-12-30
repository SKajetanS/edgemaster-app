// SIMULATED run on skis: a computed movement and what the two sensors and the phone would have
// recorded. For the example in the app and for tests of the calculations; everything is made up.
// The truth (edge angle to the snow, flex, slope) is returned along with it.
import { quat, m3, v3, RAD, DEG } from './math3d.js';
import { ACC_LSB_G, GYR_LSB_DPS } from './pipeline.js';

const G = 9.81, FS = 105, DT = 1 / FS;
const rng = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const Rx = (a) => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
const Rz = (a) => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
const Ry = (a) => [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];

export const SIM_BASE = {
  length: 80, stand: 0,        // s; stand = standing still before and after the run
  slope: 16, wave: 0,          // deg; wave = slow change of the slope along the run
  period: 5, vary: 0,          // s for two turns; vary = slow change of it, s
  heading: 40, traverse: 0,    // deg: largest direction away from the fall line; the whole run drifts to one side
  v: 10, dv: 0.3,              // m/s, change of speed within a turn
  skid: 5, lag: 0,             // deg the ski points further into the turn; ms the edge change is late
  flex0: 6, flexSym: 4, flexEarly: 3, flexOuter: 3,   // deg: mean, middle of the turn, start minus end, outer minus inner boot
  vibA: 0.3, vibG: 8,          // rms of g and deg/s
  cal: 2, bias: 0.3,           // calibration error per axis (deg), gyro offset left (deg/s)
  gpsPos: 2, gpsAlt: 1.5, gpsLate: 0,   // m, m, s
  lean: 1,                     // edge angle / angle of the forces (> 1: knees and hips bent into the turn)
  inner: 0,                    // deg less edge on the inner ski
  irregular: 0.12,
  tailFirst: null,             // snowboard: [from, to] s ridden switch, with a half turn of 1 s at both ends
};

/** @returns {{devices, gps, truth, durationS}} devices and gps as in a stored session */
export function simulateRun(opt = {}, seed = 1) {
  const o = { ...SIM_BASE, ...opt }, r = rng(seed), g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const total = o.length + 2 * o.stand, n = Math.round(total * FS), p1 = r() * 6.28, p2 = r() * 6.28;
  const period = (t) => o.period + o.vary * Math.sin(0.1 * t + 1), ramp = (t) => { const x = Math.max(0, Math.min(1, (t - o.stand) / 6, (total - o.stand - t) / 4)); return o.stand ? x * x * (3 - 2 * x) : 1; };
  const tab = [r() * 6.28 - DT * 4]; for (let i = 1; i < n + 12; i++) tab.push(tab[i - 1] + (2 * Math.PI * DT) / period(i * DT));
  const phase = (t) => { const s = Math.max(0, t / DT + 4), i = Math.floor(s); return tab[i] + (tab[i + 1] - tab[i]) * (s - i) + o.irregular * 3 * Math.sin(0.37 * t + p1); };
  const psi = (t) => (o.traverse + o.heading * ramp(t) * (1 + o.irregular * Math.sin(0.5 * t + p2)) * Math.sin(phase(t))) * RAD;
  const rate = (t) => (psi(t + 0.01) - psi(t - 0.01)) / 0.02, wMax = (o.heading * RAD * 2 * Math.PI) / o.period;
  const alpha = (t) => (o.slope + o.wave * Math.sin(0.35 * t + p1)) * RAD * ramp(t);
  const speed = (t) => (o.v + o.dv * Math.cos(2 * phase(t))) * ramp(t);
  /** side: +1 left boot, -1 right boot */
  const at = (t, side) => {
    const a = alpha(t), s = rate(t) / wMax, hd = psi(t) + o.skid * RAD * s, tl = t - o.lag / 1000;
    const down = [Math.cos(a), 0, -Math.sin(a)], nrm = [Math.sin(a), 0, Math.cos(a)], dir = (h) => [down[0] * Math.cos(h), Math.sin(h), down[2] * Math.cos(h)];
    // edge from the balance of forces across the ski, + = tilted right; + s = left turn
    const lat = speed(tl) * rate(tl) + G * Math.sin(alpha(tl)) * Math.sin(psi(tl));
    const f = dir(hd), edge = -o.lean * Math.atan2(lat, G * Math.cos(a)) + o.inner * RAD * Math.max(0, side * Math.tanh(3 * s)) * side;
    const early = -Math.sign(s) * Math.sin(phase(t)) * Math.abs(s) * 2;
    const flex = (o.flex0 + o.flexSym * (Math.abs(s) - 0.6) + o.flexEarly * early - (side * o.flexOuter * s) / 2) * RAD * ramp(t);
    const R = m3.mul(m3.mul(m3.transpose([f, v3.cross(nrm, f), nrm]), Rx(edge)), Ry(flex)), w = o.tailFirst, up = (x) => { const k = Math.max(0, Math.min(1, x + 0.5)); return k * k * (3 - 2 * k); };
    return { R: w ? m3.mul(R, Rz(Math.PI * (up(t - w[0]) - up(t - w[1])))) : R, edge, flex, vel: v3.scale(dir(psi(t)), speed(t)) };
  };
  const truth = { t: new Float64Array(n), slope: new Float64Array(n), psi: new Float64Array(n), boots: [] };
  for (let i = 0; i < n; i++) { truth.t[i] = i * DT * 1000; truth.slope[i] = alpha(i * DT) * DEG; truth.psi[i] = psi(i * DT); }
  const devices = [1, -1].map((side, k) => {
    const cal = m3.mul(Rx(g() * o.cal * RAD), m3.mul(Ry(g() * o.cal * RAD), quat.toMatrix(quat.fromAxisAngle([0, 0, 1], g() * o.cal * RAD))));
    const bias = [g(), g(), g()].map((x) => x * o.bias), raw = new Int16Array(n * 6), edge = new Float64Array(n), flex = new Float64Array(n);
    let pv = at(-DT, side), now = at(0, side), next = at(DT, side);
    for (let i = 0; i < n; i++) {
      const a = v3.scale(v3.sub(next.vel, pv.vel), 1 / (2 * DT * G)), D = m3.mul(m3.transpose(pv.R), next.R), w = DEG / (4 * DT), vib = 0.03 + 0.97 * ramp(i * DT);
      const f = m3.mulVec(cal, m3.mulVec(m3.transpose(now.R), [a[0], a[1], a[2] + 1])), gy = m3.mulVec(cal, [(D[2][1] - D[1][2]) * w, (D[0][2] - D[2][0]) * w, (D[1][0] - D[0][1]) * w]);
      for (let j = 0; j < 3; j++) {
        raw[i * 6 + j] = Math.max(-32768, Math.min(32767, Math.round((f[j] + g() * o.vibA * vib) / ACC_LSB_G)));
        raw[i * 6 + 3 + j] = Math.max(-32768, Math.min(32767, Math.round((gy[j] + bias[j] + g() * o.vibG * vib) / GYR_LSB_DPS)));
      }
      edge[i] = now.edge * DEG; flex[i] = now.flex * DEG;
      pv = now; now = next; next = at((i + 2) * DT, side);
    }
    truth.boots.push({ edge, flex });
    return {
      uid: `SYMULACJA-${'LP'[k]}`, name: `SIM-${k + 1}`, side: k + 1, fw: 'symulacja', cal: { R: m3.identity(), gyroBias: [0, 0, 0], side: k + 1, time: 0 }, odrHz: 104,
      clock: { offsetUs: 0, driftPpm: 0, bestRttMs: 0 }, seq: Uint32Array.from({ length: n }, (_, i) => i), t: Float64Array.from(truth.t), raw,
      src: new Uint8Array(n).fill(1), srcCount: [n, 0, 0], missing: 0, overruns: 0, timeFit: { ok: true, hz: FS, inlierFrac: 1, reason: '' },
    };
  });
  const gps = [], pos = [0, 0, 0], e = [g() * o.gpsPos, g() * o.gpsPos, g() * o.gpsAlt];
  for (let i = 0; i < n; i++) {
    const { vel } = at(i * DT, 1);
    if (i % FS === 0) {
      for (let j = 0; j < 3; j++) e[j] = e[j] * 0.95 + g() * (j < 2 ? o.gpsPos : o.gpsAlt) * 0.31;
      // a made-up place
      gps.push({ t: (i * DT + o.gpsLate) * 1000, lat: 45 - (pos[0] + e[0] + g() * 0.5) / 111195, lon: 5 + (pos[1] + e[1] + g() * 0.5) / 78626, acc: 4, alt: 2100 + pos[2] + e[2], altAcc: 3, speed: Math.max(0, Math.hypot(...vel) + g() * 0.3), course: null });
    }
    for (let j = 0; j < 3; j++) pos[j] += vel[j] * DT;
  }
  return { devices, gps, truth, durationS: (n - 1) * DT };
}

/** The example in the app: 90 s with longer and shorter turns. Same shape as a stored session. */
export function exampleSession(board = false, stance = 'regular') {
  if (board) {
    const s = simulateRun({ length: 86, stand: 6, slope: 14, wave: 3, period: 6, vary: 1.2, heading: 42, v: 7.5, skid: 12, flex0: 0, flexSym: 0, flexEarly: 0, flexOuter: 0, cal: 1, irregular: 0.2, vibA: 0.2, vibG: 6, tailFirst: [52, 72] }, 7);
    for (const d of s.devices) Object.assign(d.cal, { board: true, goofy: stance === 'goofy' });
    return { id: 'example', simulated: true, sport: 'snowboard', stance, name: 'Przykładowy przejazd (symulacja)', startedAt: new Date().toISOString(), durationS: s.durationS, devices: s.devices, gps: s.gps, events: [] };
  }
  const { devices, gps, durationS } = simulateRun({ length: 86, stand: 6, slope: 17, wave: 3, period: 4.8, vary: 1.2, heading: 36, v: 9, flexSym: 6, flexEarly: 4, inner: 5, cal: 1, irregular: 0.2, vibA: 0.2, vibG: 6 }, 7);
  return { id: 'example', simulated: true, name: 'Przykładowy przejazd (symulacja)', startedAt: new Date().toISOString(), durationS, devices, gps, events: [] };
}
