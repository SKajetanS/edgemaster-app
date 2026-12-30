// Position of the phone -> speed, runs, lifts, turn radius. UI-free.
//
// Input: fixes { t (ms, session time line), lat, lon, acc (m), alt (m) | null, speed (m/s) | null }.
// The phone delivers about one fix per second, good to a few metres: enough for a run or the
// size of a turn, NOT for the distance between the skis.
//  * speed        - the receiver's own (Doppler) value where present, else from the positions
//  * turn radius  - ESTIMATE: speed of the phone / rotation rate of the boots about the vertical
//  * carve radius - ESTIMATE: sidecut radius * cos(edge angle); the angle is relative to the
//                   vertical, which equals the angle to the snow only near the fall line

const EARTH = 6371008.8, RAD = Math.PI / 180;
const MAX_ACC = 35, MAX_GAP_MS = 10000, MAX_V = 60, MAX_OWN_V = 35;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const usable = (f) => Number.isFinite(f.lat) && Number.isFinite(f.lon) && f.acc > 0 && f.acc <= MAX_ACC;

/** Usable fixes in metres (x east, y north) around the first one. */
export function cleanTrack(fixes) {
  const out = [];
  let o = null;
  for (const f of fixes) {
    if (!usable(f)) continue;
    o ??= f;
    const p = { t: f.t, x: (f.lon - o.lon) * RAD * EARTH * Math.cos(o.lat * RAD), y: (f.lat - o.lat) * RAD * EARTH, acc: f.acc, alt: Number.isFinite(f.alt) ? f.alt : null, v: Number.isFinite(f.speed) && f.speed >= 0 ? f.speed : null };
    const q = out[out.length - 1];
    if (q) {
      const dt = (p.t - q.t) / 1000;
      if (dt <= 0.2) continue;
      if (Math.max(0, Math.hypot(p.x - q.x, p.y - q.y) - 2 * (p.acc + q.acc)) / dt > MAX_V) continue;   // jump
    }
    out.push(p);
  }
  return out;
}

/** One point per second; `ok` is false inside longer pauses of the reception. */
export function resampleTrack(pts) {
  const g = [];
  let j = 0;
  if (pts.length < 2) return g;
  for (let t = pts[0].t; t <= pts[pts.length - 1].t; t += 1000) {
    while (j < pts.length - 2 && pts[j + 1].t <= t) j++;
    const a = pts[j], b = pts[j + 1], k = (t - a.t) / (b.t - a.t), mix = (p, q) => p + (q - p) * k;
    const own = Math.hypot(b.x - a.x, b.y - a.y) / ((b.t - a.t) / 1000);
    g.push({
      t, x: mix(a.x, b.x), y: mix(a.y, b.y), alt: a.alt !== null && b.alt !== null ? mix(a.alt, b.alt) : null,
      v: a.v !== null && b.v !== null ? mix(a.v, b.v) : own, ok: b.t - a.t <= MAX_GAP_MS,
    });
  }
  // speeds worked out from positions: a jump after a frozen position is not a speed
  g.forEach((p, i) => { if (p.v > MAX_OWN_V) p.v = i ? g[i - 1].v : 0; });
  // single wrong speed values must not become the "maximum"
  const v = g.map((p) => p.v);
  g.forEach((p, i) => { if (i && i < g.length - 1) p.v = median([v[i - 1], v[i], v[i + 1]]); });
  const alt = g.map((p) => p.alt);
  g.forEach((p, i) => {
    const w = alt.slice(Math.max(0, i - 4), i + 5).filter((a) => a !== null);
    p.h = w.length ? mean(w) : null;
  });
  return g;
}

/** Splits the track into runs ('run'), lifts ('lift') and the rest. Needs altitude. */
export function segments(g) {
  const W = 8, kind = g.map((p, i) => {
    const a = g[Math.max(0, i - W)], b = g[Math.min(g.length - 1, i + W)], dt = (b.t - a.t) / 1000;
    if (!p.ok || a.h === null || b.h === null || dt < W) return 'rest';
    const vz = (b.h - a.h) / dt, v = mean(g.slice(Math.max(0, i - 4), i + 5).map((q) => q.v));
    return vz < -0.35 && v > 1.5 ? 'run' : vz > 0.35 ? 'lift' : 'rest';   // no speed: the position often freezes in a cabin, the height does not
  });
  let segs = [];
  kind.forEach((k, i) => { const s = segs[segs.length - 1]; if (s?.kind === k) s.b = i; else segs.push({ kind: k, a: i, b: i }); });
  const join = (list) => list.reduce((o, s) => { const p = o[o.length - 1]; if (p?.kind === s.kind) p.b = s.b; else o.push({ ...s }); return o; }, []);
  // a short stop or flat part between two pieces of the same kind belongs to them
  for (let i = 1; i < segs.length - 1; i++) {
    const s = segs[i];
    const k = segs[i - 1].kind;
    if (s.kind !== 'rest' || k !== segs[i + 1].kind) continue;
    // a lift that stops for a while, or without reception in between, is still the same lift
    if (s.b - s.a < 45 || (k === 'lift' && s.b - s.a < 180 && !(g[s.b].h < g[s.a].h - 6))) s.kind = k;
  }
  segs = join(segs);
  for (const s of segs) if (s.kind !== 'rest' && (s.b - s.a < 15 || Math.abs(g[s.a].h - g[s.b].h) < 12)) s.kind = 'rest';
  return join(segs).map((s) => {
    const p = g.slice(s.a, s.b + 1);
    let dist = 0;
    for (let i = 1; i < p.length; i++) dist += ((p[i].v + p[i - 1].v) / 2) * ((p[i].t - p[i - 1].t) / 1000);
    const t0 = p[0].t, t1 = p[p.length - 1].t, drop = p[0].h === null || p[p.length - 1].h === null ? NaN : p[0].h - p[p.length - 1].h;
    return { kind: s.kind, a: s.a, b: s.b, t0, t1, dist, drop, maxSpeed: Math.max(...p.map((q) => q.v)), meanSpeed: dist / Math.max(1, (t1 - t0) / 1000), slopeDeg: Math.atan2(drop, dist) / RAD };
  });
}

/**
 * Parts of a recording whose turns must not be counted: lifts, walking and, once runs were
 * recognised, everything between them. Where the position is missing nothing is left out.
 * @param {object|null} track   analyzeTrack()
 * @param {{kind:string, t0:number, t1:number}[]} acts  activities().segs
 */
export function notSkiing(track, acts = []) {
  const out = acts.filter((x) => x.kind === 'walk').map(({ t0, t1 }) => ({ t0, t1 }));
  for (const s of track?.segs ?? []) {
    if (s.kind === 'lift') out.push({ t0: s.t0, t1: s.t1 });
    if (s.kind !== 'rest' || !track.runs.length) continue;
    for (let i = s.a, a = null; i <= s.b + 1; i++) {
      const ok = i <= s.b && track.pts[i].ok;
      if (ok) a ??= i;
      else if (a !== null) { out.push({ t0: track.pts[a].t, t1: track.pts[Math.min(i, s.b)].t }); a = null; }
    }
  }
  return out;
}

/** @param {object[]} fixes  session.gps */
export function analyzeTrack(fixes) {
  const clean = cleanTrack(fixes ?? []), pts = resampleTrack(clean);
  if (pts.length < 5) return null;
  const segs = segments(pts), runs = segs.filter((s) => s.kind === 'run');
  const sum = (k) => runs.reduce((s, r) => s + r[k], 0);
  const { lat, lon } = fixes.find(usable);
  return {
    origin: { lat, lon },            // x = y = 0
    fixes: clean, pts, segs, runs,
    maxSpeed: Math.max(...(runs.length ? runs.map((r) => r.maxSpeed) : pts.filter((p) => p.ok).map((p) => p.v)), 0),
    dist: sum('dist'), drop: sum('drop'),
  };
}

const at = (pts, t) => pts[Math.min(pts.length - 1, Math.max(0, Math.round((t - pts[0].t) / 1000)))];

/**
 * Speed and radius of every turn (adds `speed`, `radius`, `carveRadius` to the turns).
 * @param {object[]} turns       analyzeSession().turns
 * @param {{t:ArrayLike<number>, yaw:ArrayLike<number>}[]} boots  rotation about the vertical, deg/s
 * @param {object} track         analyzeTrack()
 * @param {number|null} sidecut  radius printed on the ski, m
 */
export function turnRadii(turns, boots, track, sidecut = null) {
  const pos = boots.map(() => 0);
  const out = { radius: NaN, carveRadius: NaN, n: 0 };
  if (!track) return out;
  const { pts } = track, end = pts[pts.length - 1].t;
  for (const x of turns) {
    if (x.tStart < pts[0].t || x.tEnd > end) continue;
    const rates = boots.map((b, k) => {
      let s = 0, n = 0;
      while (pos[k] < b.t.length && b.t[pos[k]] < x.tStart) pos[k]++;
      for (let i = pos[k]; i < b.t.length && b.t[i] <= x.tEnd; i++) { s += b.yaw[i]; n++; }
      return n > 10 ? s / n : NaN;
    }).filter(Number.isFinite);
    const p = [x.tStart, (x.tStart + x.tEnd) / 2, x.tEnd].map((t) => at(pts, t));
    if (!rates.length || p.some((q) => !q.ok)) continue;
    x.speed = mean(p.map((q) => q.v));
    const w = Math.abs(mean(rates)) * RAD;
    if (x.speed < 3 || w < 5 * RAD) continue;       // standing, or a straight line
    x.radius = x.speed / w;
    const outer = x.dir === 'right' ? x.maxEdgeL ?? x.maxEdgeR : x.maxEdgeR ?? x.maxEdgeL;
    if (sidecut > 0 && Number.isFinite(outer)) x.carveRadius = sidecut * Math.cos(Math.min(outer, 85) * RAD);
  }
  const good = turns.filter((x) => x.radius);
  out.n = good.length;
  out.radius = median(good.map((x) => x.radius));
  out.carveRadius = median(good.map((x) => x.carveRadius).filter(Number.isFinite));
  return out;
}
