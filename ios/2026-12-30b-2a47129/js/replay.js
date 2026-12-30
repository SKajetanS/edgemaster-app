// Replay of a recorded run: the skis in 3D at the recorded angles, moving along the estimated
// path when the recording has a track. One time cursor drives the 3D view, the map and the chart.
import { BootView } from './boot3d.js';
import { EDGE_STEPS, LIFT } from './map.js';

const RAD = Math.PI / 180;
const WRAP = 5120;                   // cm, period of the snow pattern in boot3d.js
const GAP_MS = 300;                  // longer pauses in the samples are shown as missing data
const AHEAD_S = 9, AHEAD_M = 90, BEHIND_M = 8;
const hex = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16) / 255);
const rgb = EDGE_STEPS.map((s) => hex(s.color)), grey = hex(LIFT);
const mod = (x, m) => ((x % m) + m) % m;

let shared = null;                   // one WebGL context for all replays
function stage() {
  if (!shared) {
    const box = document.createElement('div');
    box.className = 'rp-stage';
    box.innerHTML = '<canvas></canvas>';
    shared = { box, view: new BootView(box.firstChild, () => 4) };
  }
  return shared;
}

/** Index of the last sample not later than t. */
function before(t, x) {
  let a = 0, b = t.length - 1;
  while (a < b) { const m = (a + b + 1) >> 1; if (t[m] <= x) a = m; else b = m - 1; }
  return a;
}
/** Flat strip along points [x, y, ...] in cm around the skis; half width and colour per point. */
function strip(p, half, color) {
  const n = p.length, pts = new Float32Array(n * 4), rgba = new Float32Array(n * 8);
  for (let i = 0; i < n; i++) {
    const a = p[Math.max(0, i - 1)], b = p[Math.min(n - 1, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, h = half(p[i]);
    pts.set([p[i][0] - (dy / l) * h, p[i][1] + (dx / l) * h, p[i][0] + (dy / l) * h, p[i][1] - (dx / l) * h], i * 4);
    const c = color(p[i]);
    rgba.set(c, i * 8); rgba.set(c, i * 8 + 4);
  }
  return { pts, rgba };
}

export class Replay {
  /**
   * @param {object} o
   *   boots: [{side:'left'|'right', t, roll, pitch}] degrees
   *   path:  estimatePath() | null, edges: edge angle of the turn per path point, kinds: 'run'|'lift'|'rest' per path point, segs: track.segs
   *   onTime(t, {left, right, speed, i}): after every change of the cursor
   *   onPlay(playing)
   *   rig: null = skis, {goofy} = snowboard; heading(t): direction of its nose from the direction of travel, rad
   */
  constructor({ boots, path, edges, kinds, segs, onTime, onPlay, rig = null, heading = null }) {
    Object.assign(this, { boots, path, edges, kinds, onTime, onPlay, rig, heading });
    this.t0 = Math.min(...boots.map((b) => b.t[0]));
    this.t1 = Math.max(...boots.map((b) => b.t[b.t.length - 1]));
    this.t = this.t0;
    this.rate = 1;
    this.playing = false;
    const { box, view } = stage();
    this.box = box; this.view = view;
    view.showcase(false);
    view.setRig(rig);
    // Skis lie on the snow, so their mean pitch is the slope: only the difference is drawn.
    if (path) for (const b of boots) { b.sum = new Float64Array(b.t.length + 1); for (let i = 0; i < b.t.length; i++) b.sum[i + 1] = b.sum[i] + b.pitch[i]; }
    // The grooming runs along each run (or lift) as a whole.
    this.piste = path ? segs.map((s) => {
      const at = (t) => path[Math.min(path.length - 1, Math.max(0, Math.round((t - path[0].t) / 100)))], a = at(s.t0), b = at(s.t1);
      return { t1: s.t1, a: Math.hypot(b.x - a.x, b.y - a.y) > 5 ? Math.atan2(b.y - a.y, b.x - a.x) : a.cam };
    }) : [];
    for (const side of ['left', 'right']) { view.pose(side, 0, 0); view.clear(side); }   // nothing left from the last replay
  }

  mount(host) { host.prepend(this.box); this.show(); }

  seek(t) { this.t = Math.min(this.t1, Math.max(this.t0, t)); this.show(); }
  toggle(on = !this.playing) {
    if (on && this.t >= this.t1) this.t = this.t0;
    this.playing = on;
    this.last = null;
    this.onPlay(on);
    this.show();
  }

  /** Called for every picture of the page. */
  frame(now) {
    if (!this.box.isConnected || !this.box.clientWidth) { if (this.playing) this.toggle(false); return; }
    if (this.playing) {
      const dt = this.last === null ? 0 : Math.min(now - this.last, 100);
      this.last = now;
      this.t += dt * this.rate;
      if (this.t >= this.t1) { this.t = this.t1; this.toggle(false); } else this.show();
    }
    if (!this.covered) this.view.draw();       // under the 3D map nobody sees the skis
  }

  /** Point of the path at the current time: interpolated, null outside the track. */
  place() {
    const p = this.path;
    if (!p) return null;
    const s = (this.t - p[0].t) / 100, i = Math.floor(s);
    if (i < 0 || i >= p.length - 1) return null;
    const k = s - i, a = p[i], b = p[i + 1], turn = (u, v) => u + Math.atan2(Math.sin(v - u), Math.cos(v - u)) * k;
    return { i, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, v: a.v + (b.v - a.v) * k, ok: a.ok, dir: turn(a.dir, b.dir), cam: turn(a.cam, b.cam) };
  }

  show() {
    const { view, t } = this, p = this.place(), out = { left: null, right: null, speed: p?.ok ? p.v : null, i: p?.i ?? null };
    const flat = p ? Math.min(1, Math.max(0, p.v - 1) / 2) : 0;
    const yaw = p ? Math.atan2(Math.sin(p.dir - p.cam), Math.cos(p.dir - p.cam)) * flat + (this.heading?.(t) ?? 0) : this.heading?.(t) ?? 0;
    for (const b of this.boots) {
      const i = before(b.t, t), j = Math.min(i + 1, b.t.length - 1), span = b.t[j] - b.t[i];
      if (t < b.t[0] - GAP_MS || span > GAP_MS || t - b.t[i] > GAP_MS) { view.clear(b.side); continue; }
      const k = span > 0 ? Math.min(1, Math.max(0, (t - b.t[i]) / span)) : 0;
      const roll = b.roll[i] + (Math.abs(b.roll[j] - b.roll[i]) < 90 ? (b.roll[j] - b.roll[i]) * k : 0);
      let pitch = b.pitch[i] + (b.pitch[j] - b.pitch[i]) * k;
      if (flat) { const u = Math.max(0, i - 156), w = Math.min(b.t.length, i + 157); pitch -= (flat * (b.sum[w] - b.sum[u])) / (w - u); }
      view.pose(b.side, roll * RAD, pitch * RAD, yaw);
      out[b.side] = roll;
    }
    if (this.path) {
      if (p) this.last3d = p;
      const q = p ?? this.last3d ?? { ...this.path[0], i: 0 }, a = (this.piste.find((s) => s.t1 >= t) ?? this.piste[this.piste.length - 1]).a;
      const c = Math.cos(a), s = Math.sin(a);
      view.setGround({ a: q.cam - a, x: mod((q.x * c + q.y * s) * 100, WRAP), y: mod((q.y * c - q.x * s) * 100, WRAP), still: this.playing ? Math.max(0, 1 - (q.v * this.rate) / 4) : 1 });
      view.setLine(this.strips(q));
    } else { view.setGround(null); view.setLine(null); }
    this.onTime(t, out);
  }

  /** What was skied (two grooves, one from a snowboard) and what comes next (one line in the colours of the map). */
  strips(q) {
    const { path, edges, kinds } = this, c = Math.cos(q.cam), s = Math.sin(q.cam), out = [];
    const local = (p, i) => { const x = (p.x - q.x) * 100, y = (p.y - q.y) * 100; return [x * c + y * s, y * c - x * s, i]; };
    const ahead = [[0, 0, q.i]], back = [[0, 0, q.i]];
    let d = 0;
    for (let i = q.i + 1; i < path.length && i <= q.i + AHEAD_S * 10 && d < AHEAD_M; i++) {
      d += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
      if (!path[i].ok) break;
      const p = local(path[i], i), o = ahead[ahead.length - 1];
      if (Math.hypot(p[0] - o[0], p[1] - o[1]) > 15) ahead.push(p);
    }
    for (let i = q.i, l = 0; i >= 0 && l < BEHIND_M; i--) {
      if (i < q.i) l += Math.hypot(path[i].x - path[i + 1].x, path[i].y - path[i + 1].y);
      if (!path[i].ok) break;
      const p = local(path[i], i), o = back[back.length - 1];
      if (Math.hypot(p[0] - o[0], p[1] - o[1]) > 15) back.push(p);
    }
    if (back.length > 1) for (const side of this.rig ? [0] : [-1, 1]) {
      const off = back.map((p, i) => { const a = back[Math.max(0, i - 1)], b = back[Math.min(back.length - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [p[0] - ((b[1] - a[1]) / l) * 15 * side, p[1] + ((b[0] - a[0]) / l) * 15 * side]; });
      out.push(strip(off, () => (this.rig ? 9 : 3.5), () => [0.40, 0.55, 0.72, 0.75]));
    }
    if (ahead.length > 1) out.push(strip(ahead, (p) => 5 + 0.0045 * Math.hypot(p[0], p[1]), (p) => {
      const e = edges[p[2]] ?? 0, r = Math.hypot(p[0], p[1]) / 100;
      return [...(kinds[p[2]] === 'run' ? rgb[EDGE_STEPS.reduce((k, x, i) => (e >= x.from ? i : k), 0)] : grey), Math.min(1, Math.max(0, r - 0.6)) * Math.min(1, (AHEAD_M - r) / 30)];
    }));
    return out.length ? out : null;
  }
}
