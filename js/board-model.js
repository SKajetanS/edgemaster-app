// Snowboard with bindings and soft boots, computed here instead of loaded from a file.
// Axes as in boot3d.js: x to the nose, y left, z up, cm; the soles stand at z = 0 and the base lies
// at the height of the ski base. Drawn for regular (toes on the right); goofy is its mirror image.
const BASE = -3.9, TOP = -3.0, NOSE = 80, TAIL = 76, FLAT = 58;
export const EDGE_Y = 14;                 // half width at the contact points
const STANCE = 26, ANGLE = { F: 15, B: -9 };      // cm from the middle, deg: usual duck stance

const mat = (r, g, b, rough, metal = 0) => ({ color: [r, g, b], rough, metal });
const LOOK = {
  top: mat(0.62, 0.63, 0.65, 0.30), dark: mat(0.030, 0.034, 0.042, 0.40), base: mat(0.03, 0.03, 0.033, 0.35), steel: mat(0.55, 0.56, 0.58, 0.32, 1),
  plastic: mat(0.022, 0.023, 0.026, 0.42), boot: mat(0.075, 0.080, 0.090, 0.70), sole: mat(0.80, 0.81, 0.82, 0.55), liner: mat(0.018, 0.018, 0.020, 0.92), accent: mat(0.55, 0.56, 0.58, 0.6),
};

/** Collects triangles of one look. */
class Mesh {
  constructor() { this.p = []; this.i = []; }
  grid(rows, closed = false) {            // rows of points of the same number
    const base = this.p.length / 3, m = rows[0].length;
    for (const r of rows) for (const v of r) this.p.push(...v);
    for (let a = 0; a + 1 < rows.length; a++) for (let b = 0; b + (closed ? 0 : 1) < m; b++) {
      const c = (b + 1) % m, u = base + a * m, w = u + m;
      this.i.push(u + b, w + b, u + c, u + c, w + b, w + c);
    }
  }
  fan(ring, mid) { this.grid([ring, ring.map(() => mid)], true); }
  prim(look, part, name, ao) {
    const pos = Float32Array.from(this.p), nrm = new Float32Array(pos.length), idx = Uint16Array.from(this.i);
    for (let k = 0; k < idx.length; k += 3) {
      const [a, b, c] = [idx[k] * 3, idx[k + 1] * 3, idx[k + 2] * 3], u = [0, 1, 2].map((j) => pos[b + j] - pos[a + j]), v = [0, 1, 2].map((j) => pos[c + j] - pos[a + j]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      for (const q of [a, b, c]) for (let j = 0; j < 3; j++) nrm[q + j] += n[j];
    }
    return { name, part, ...look, pos, nrm, idx, ao: Float32Array.from({ length: pos.length / 3 }, (_, k) => ao(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2])) };
  }
}

const smooth = (x) => { const k = Math.max(0, Math.min(1, x)); return k * k * (3 - 2 * k); };
/** Half width and height of the board along its length. */
function shape(x) {
  const end = x > 0 ? NOSE : TAIL, a = Math.abs(x), k = Math.max(0, (a - FLAT) / (end - FLAT));
  return { w: k > 0 ? EDGE_Y * Math.sqrt(Math.max(0, 1 - k ** 2.4)) : 12.4 + (EDGE_Y - 12.4) * (a / FLAT) ** 2, up: 6.5 * k * k };
}
function board() {
  const xs = [];
  for (let k = 0; k <= 72; k++) { const u = -Math.cos((Math.PI * k) / 72); xs.push(u < 0 ? u * TAIL : u * NOSE); }
  const cross = 8, across = (x, z, s = 1) => { const { w, up } = shape(x); return Array.from({ length: cross + 1 }, (_, j) => [x, s * w * ((2 * j) / cross - 1), z + up]); };
  const out = [], shade = (x, y) => 1 - 0.55 * Math.max(0, 1 - Math.hypot((Math.abs(x) - STANCE) / 13, y / 17));      // under the boots
  const band = (from, to, look) => { const m = new Mesh(); m.grid(xs.filter((x, k) => (xs[k + 1] ?? x) >= from && (xs[k - 1] ?? x) <= to).map((x) => across(Math.max(from, Math.min(to, x)), TOP))); out.push(m.prim(look, null, '', shade)); };
  band(-TAIL, -52, LOOK.dark); band(-52, 52, LOOK.top); band(52, NOSE, LOOK.dark);
  const low = new Mesh(); low.grid(xs.map((x) => across(x, BASE, -1))); out.push(low.prim(LOOK.base, null, '', () => 0.8));
  for (const s of [-1, 1]) { const e = new Mesh(); e.grid(xs.map((x) => { const { w, up } = shape(x); return [[x, s * w, BASE + up], [x, s * (w + 0.12), (BASE + TOP) / 2 + up], [x, s * w, TOP + up]]; })); out.push(e.prim(LOOK.steel, null, '', () => 1)); }
  return out;
}

// Outline of the boot at a height: middle (towards the toes), half length, half width.
const LAST = [[0, 0.4, 15.2, 4.9], [1.2, 0.4, 15.6, 5.4], [3, 0.3, 15.4, 5.5], [5.5, -0.5, 14.3, 5.4], [7.6, -2.4, 12.0, 5.2], [10, -4.7, 9.3, 5.1], [13, -6.2, 7.6, 5.0], [17, -6.4, 7.2, 5.2], [22, -5.7, 7.4, 5.6], [26.5, -4.8, 7.8, 5.9]];
function last(z) {
  let k = 0;
  while (k < LAST.length - 2 && LAST[k + 1][0] < z) k++;
  const a = LAST[k], b = LAST[k + 1], u = (z - a[0]) / (b[0] - a[0]);
  return [1, 2, 3].map((j) => a[j] + (b[j] - a[j]) * u);
}
/** Point of the outline; a = 0 at the toes, pi at the heel; out = distance from the boot. */
function around(z, a, out = 0) {
  const [m, l, w] = last(z), c = Math.cos(a), s = Math.sin(a), q = 0.78;
  return [m + Math.sign(c) * (l + out) * Math.abs(c) ** q, Math.sign(s) * (w + out) * Math.abs(s) ** q, z];
}
function foot(part) {
  const N = 32, ring = (z, out = 0) => Array.from({ length: N }, (_, k) => around(z, (2 * Math.PI * k) / N, out)), out = [];
  const t = (ANGLE[part] * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t), x0 = part === 'F' ? STANCE : -STANCE;
  // the foot points to -y (right), turned by the angle of the binding towards the nose; the boot is centred over the board
  const place = (m) => { for (let k = 0; k < m.p.length; k += 3) { const [u, v] = [m.p[k] + 1, m.p[k + 1]]; m.p[k] = x0 + u * s + v * c; m.p[k + 1] = -u * c + v * s; } return m; };
  const add = (m, look, name = '', ao = (x, y, z) => 0.45 + 0.55 * smooth(z / 12)) => out.push(place(m).prim(look, part, name, ao));
  const shell = new Mesh(); shell.grid([2, 3, 4.2, 5.5, 6.6, 7.6, 8.8, 10, 11.5, 13, 15, 17, 19.5, 22, 24.5, 26.5].map((z) => ring(z)), true); add(shell, LOOK.boot);
  const sole = new Mesh(); sole.grid([0, 0.8, 1.6, 2.2].map((z) => ring(z, 0.25)), true); sole.grid([ring(2.2, 0.25), ring(2.2, -0.4)], true); add(sole, LOOK.sole);
  const cuff = new Mesh(); cuff.grid([ring(26.5), ring(27.4, -0.5), ring(27.2, -1.3), ring(22, -1.5)], true); cuff.fan(ring(22, -1.5), [last(22)[0], 0, 22]); add(cuff, LOOK.liner);
  // tongue, a little in front of the shaft
  const tongue = new Mesh(); tongue.grid([11, 14, 18, 22, 26, 29].map((z) => Array.from({ length: 9 }, (_, k) => { const p = around(Math.min(z, 26.5), ((k - 4) / 4) * 0.75, 0.5); return [p[0] + (z > 26.5 ? 0.4 : 0), p[1], z]; }))); add(tongue, LOOK.plastic);
  // binding: plate, heel cup, highback, two straps
  const plate = new Mesh(), rim = (z, g) => Array.from({ length: N }, (_, k) => { const a = (2 * Math.PI * k) / N, u = Math.cos(a), v = Math.sin(a); return [-1.5 + (12 + g) * Math.sign(u) * Math.abs(u) ** 0.45, (5.6 + g) * Math.sign(v) * Math.abs(v) ** 0.45, z]; });
  plate.grid([rim(TOP, 0.6), rim(-0.6, 0.6), rim(-0.05, 0.1)], true); plate.fan(rim(-0.05, 0.1), [-1.5, 0, -0.05]); add(plate, LOOK.plastic, '', () => 0.6);
  const arc = (z, a, n, g) => Array.from({ length: n + 1 }, (_, k) => around(Math.max(0, z), Math.PI - a + (2 * a * k) / n, g));
  const cup = new Mesh(); cup.grid([[-0.5, 1.35], [2, 1.35], [5, 1.25]].map(([z, a]) => arc(z, a, 16, 0.7).map((p) => [p[0], p[1], z]))); add(cup, LOOK.steel, '', () => 0.8);
  const back = new Mesh(); back.grid([[3, 1.0], [7, 1.0], [12, 0.95], [17, 1.0], [22, 0.95], [25.5, 0.7], [26.5, 0.35]].map(([z, a]) => arc(z, a, 14, 1.0).map((p) => [p[0] - (z > 14 ? 0.05 * (z - 14) : 0), p[1], z]))); add(back, LOOK.accent, 'accent', () => 0.95);
  const strap = (z0, z1, rise, a, g) => { const m = new Mesh(); m.grid([[z0, g], [z0 + 0.3, g + 0.5], [z1 - 0.3, g + 0.5], [z1, g]].map(([z, h]) => Array.from({ length: 25 }, (_, k) => { const b = a * ((2 * k) / 24 - 1); return around(z + rise * Math.cos(b / 1.2), b, h); }))); return m; };
  add(strap(6.2, 10.4, 2.2, 1.9, 0.35), LOOK.accent, 'accent', () => 0.95);
  add(strap(2.6, 5.0, 0.3, 1.25, 0.35), LOOK.accent, 'accent', () => 0.95);
  return out;
}

export const boardPrims = () => [...board(), ...foot('F'), ...foot('B')];
