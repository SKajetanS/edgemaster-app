// What was going on in a recording besides skiing: walking, lifts, standing. UI-free.
// EXPERIMENTAL: the limits were chosen on made-up movements, not on recordings from the slope.
//
//  * walk - each boot swings forwards and back once per double step and stands almost still in
//           between; that rhythm, at 0.8-2.2 s, is what is looked for. In turns the boot never rests
//           and tilts sideways instead.
//  * lift - from the track (the phone gains height), see gps.js. The boots alone cannot tell a
//           chair lift from standing in a queue, so without a track it is only 'rest'.
//  * rest - hardly any movement for a minute or more.
const STEP = 1000, WIN = 5000, FS = 25;
const MIN_WALK_MS = 6000, JOIN_MS = 5000, MIN_REST_MS = 60000, WALK_MAX_V = 2.5;

/** Means over equal steps of 1/FS s; NaN where the samples have a hole. */
function binned(t, x, t0, n) {
  const sum = new Float64Array(n), cnt = new Uint16Array(n), dt = 1000 / FS;
  for (let i = 0; i < t.length; i++) { const k = Math.floor((t[i] - t0) / dt); if (k >= 0 && k < n) { sum[k] += x[i]; cnt[k]++; } }
  return sum.map((s, k) => (cnt[k] ? s / cnt[k] : NaN));
}

/** Rhythm of steps in one window of one boot. @returns 'walk' | 'rest' | 'other' | null (no data) */
export function windowKind(gx, gy, gm, g) {
  const n = gy.length;
  let mx = 0, my = 0, mg = 0;
  for (let i = 0; i < n; i++) { if (Number.isNaN(gy[i])) return null; mx += gx[i] / n; my += gy[i] / n; mg += g[i] / n; }
  let vx = 0, vy = 0, vg = 0, quiet = 0, calm = 0, peak = 0;
  for (let i = 0; i < n; i++) {
    vx += (gx[i] - mx) ** 2 / n; vy += (gy[i] - my) ** 2 / n; vg += (g[i] - mg) ** 2 / n; calm += gm[i] ** 2 / n;
    if (gm[i] < 30) quiet++;
    peak = Math.max(peak, Math.abs(gy[i]));
  }
  if (Math.sqrt(calm) < 6 && Math.sqrt(vg) < 0.05) return 'rest';
  if (peak < 60 || quiet < 0.25 * n || vy < vx) return 'other';
  let best = 0;
  for (let lag = Math.round(0.8 * FS); lag <= 2.2 * FS; lag++) {
    let c = 0, a = 0, b = 0;
    for (let i = lag; i < n; i++) { const u = gy[i] - my, v = gy[i - lag] - my; c += u * v; a += u * u; b += v * v; }
    best = Math.max(best, c / Math.sqrt(a * b || 1));
  }
  return best > 0.55 ? 'walk' : 'other';
}

/**
 * @param {{t:ArrayLike<number>, gx, gy, gm, g}[]} boots  rotation in boot axes (deg/s; x = along the
 *   ski, y = across), its size, size of the acceleration (g)
 * @param {object|null} track  analyzeTrack()
 * @returns {{segs:{kind:'ski'|'lift'|'walk'|'rest'|'other', t0, t1}[], total:Object<string, number>}} total in s
 */
export function activities(boots, track) {
  const use = boots.filter((b) => b.t.length > 100);
  if (!use.length) return { segs: [], total: {} };
  const t0 = Math.min(...use.map((b) => b.t[0])), t1 = Math.max(...use.map((b) => b.t[b.t.length - 1]));
  const n = Math.ceil(((t1 - t0) / 1000) * FS), W = (WIN / 1000) * FS, steps = Math.max(1, Math.floor((t1 - t0) / STEP));
  const sig = use.map((b) => ['gx', 'gy', 'gm', 'g'].map((k) => binned(b.t, b[k], t0, n)));
  const at = (t) => track?.pts[Math.min(track.pts.length - 1, Math.max(0, Math.round((t - track.pts[0].t) / 1000)))];
  const kinds = [];
  for (let s = 0; s < steps; s++) {
    const t = t0 + (s + 0.5) * STEP, seg = track?.segs.find((x) => t >= x.t0 && t <= x.t1 && x.kind !== 'rest');
    if (seg) { kinds.push(seg.kind === 'run' ? 'ski' : 'lift'); continue; }
    const a = Math.min(Math.max(0, n - W), Math.max(0, Math.round(((s + 0.5) * STEP - WIN / 2) / 1000 * FS)));
    const k = sig.map((q) => windowKind(...q.map((x) => x.subarray(a, a + W)))).filter(Boolean), p = at(t);
    const slow = !p?.ok || p.v < WALK_MAX_V;
    kinds.push(k.length && k.every((x) => x === 'rest') ? 'rest' : slow && k.includes('walk') && !k.includes('rest') ? 'walk' : 'other');
  }
  const group = () => kinds.reduce((o, k, i) => { const p = o[o.length - 1]; if (p?.kind === k) p.b = i + 1; else o.push({ kind: k, a: i, b: i + 1 }); return o; }, []);
  const fill = (s, k) => kinds.fill(k, s.a, s.b);
  for (const k of ['walk', 'rest']) group().forEach((s, i, l) => { if (i && i < l.length - 1 && s.kind === 'other' && l[i - 1].kind === k && l[i + 1].kind === k && (s.b - s.a) * STEP <= JOIN_MS) fill(s, k); });
  for (const s of group()) if ((s.kind === 'walk' && (s.b - s.a) * STEP < MIN_WALK_MS) || (s.kind === 'rest' && (s.b - s.a) * STEP < MIN_REST_MS)) fill(s, 'other');
  const total = {}, segs = group().map((s) => ({ kind: s.kind, t0: t0 + s.a * STEP, t1: s.b === steps ? t1 : t0 + s.b * STEP }));
  for (const s of segs) total[s.kind] = (total[s.kind] ?? 0) + (s.t1 - s.t0) / 1000;
  return { segs, total };
}
