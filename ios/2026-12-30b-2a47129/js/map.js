// The recorded track on a flat map, north up. Without a background it works without a network and
// tells no server where the user is; the user can choose a background (tiles.js).
import { BASES, fetchTile } from './tiles.js';
import { Pistes } from './pistes.js';
import { TILE, fromLocal, toPx } from '../algorithms/maptiles.js';

/** Edge angle steps, one hue from light to dark. */
export const EDGE_STEPS = [
  { from: 0, color: '#86bdb4', label: 'do 20°' },
  { from: 20, color: '#3f978b', label: '20–40°' },
  { from: 40, color: '#0f6a60', label: '40–60°' },
  { from: 60, color: '#06312d', label: 'ponad 60°' },
];
export const LIFT = '#a9b7c3';
const stepOf = (v) => EDGE_STEPS.reduce((k, s, i) => (v >= s.from ? i : k), 0);

const MAX_ZOOM = 18, MIN_ZOOM = 9, KEEP = 260, AT_ONCE = 10, CALM_MS = 140, PISTE_MS = 900;   // zoom as on web maps; tiles kept; requests at the same time

/**
 * Flat map of a track with an optional background. Coordinates: "world" = Web Mercator, 0..1.
 * One finger touches the track (onTouch), two fingers move and zoom. On the full screen one
 * finger moves the map and a tap touches the track.
 */
export class TrackMap {
  constructor(canvas, spot, { onTouch, onTrouble = () => {} }) {
    Object.assign(this, { canvas, spot, onTouch, onTrouble, full: false, mark: null, own: false, pts: [], xy: null, from: 0, to: 0 });
    this.base = BASES.none; this.cache = new Map(); this.want = []; this.busy = 0; this.bad = 0; this.good = 0;
    this.ski = new Pistes(() => { if (!this.closed) this.draw(); });
    this.x = 0.5; this.y = 0.35; this.z = 14;
    this._fingers();
    new ResizeObserver(() => { if (!canvas.clientWidth) return; if (!this.own && this.xy) this.fit(); else this.draw(); }).observe(canvas);
  }
  close() { this.closed = true; for (const v of this.cache.values()) v.busy?.abort?.(); this.cache.clear(); clearTimeout(this.late); clearTimeout(this.calm); clearTimeout(this.again); }

  /** kind(i), edge(i): as in analyzeTrack() and per turn; spots: marked points {i, kind}, a fall is filled, a hop is small; fit: show the whole part again */
  setTrack({ pts, origin, kind, edge, spots = [], from = 0, to = pts.length - 1 }, fit = true) {
    if (pts !== this.pts) {
      const w = this.xy = new Float64Array(pts.length * 2), [x0, y0] = toPx(origin.lat, origin.lon, 0), [xe] = toPx(...fromLocal(origin, 1000, 0), 0), k = (xe - x0) / 1000 / TILE;
      // over a few kilometres the projection is a plain scale, except for a tiny change with the latitude
      for (let i = 0; i < pts.length; i++) { w[2 * i] = x0 / TILE + pts[i].x * k; w[2 * i + 1] = toPx(fromLocal(origin, 0, pts[i].y)[0], 0, 0)[1] / TILE; }
      this.metre = k; this.y0 = y0;
    }
    Object.assign(this, { pts, origin, kind, edge, spots, from, to });
    this._pistes();
    if (fit) this.fit(); else this.draw();
  }
  setBase(name) { this.base = BASES[name] ?? BASES.none; this.bad = this.good = 0; this._pistes(); this.draw(); }
  /** Asks for the pistes only when a background was chosen, for the same reason as the tiles. */
  _pistes() {
    if (!this.base.layers.length || !this.pts.length) return;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of this.pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
    const [s, w] = fromLocal(this.origin, x0, y0), [n, e] = fromLocal(this.origin, x1, y1);
    this.ski.need({ s, w, n, e });
    // the question about the pistes can take half a minute: ready-made pictures fill the time
    if (!this.ski.now && !this.late) { this.askedAt = Date.now(); this.late = setTimeout(() => { if (!this.closed) this.draw(); }, PISTE_MS + 10); }
  }

  fit() {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = this.from; i <= this.to; i++) { const x = this.xy[2 * i], y = this.xy[2 * i + 1]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight, least = 60 * this.metre;
    this.x = (x0 + x1) / 2; this.y = (y0 + y1) / 2; this.own = false;
    const k = Math.min((W - 44) / Math.max(x1 - x0, least), (H - 64) / Math.max(y1 - y0, least));
    this.z = Math.max(MIN_ZOOM, Math.min(this.base === BASES.none ? 20 : 16.5, Math.log2(Math.max(1, k) / TILE)));
    this.draw();
  }
  /** Zoom by a factor around a point of the screen. */
  zoom(f, px = this.canvas.clientWidth / 2, py = this.canvas.clientHeight / 2) {
    const a = this._world(px, py);
    this.z = Math.min(this.base === BASES.none ? 20 : MAX_ZOOM, Math.max(MIN_ZOOM, this.z + Math.log2(f)));
    const b = this._world(px, py);
    this.x += a[0] - b[0]; this.y += a[1] - b[1]; this.own = true;
    // while the fingers still zoom, the steps in between are not worth a download
    this.calmAt = Date.now() + CALM_MS; clearTimeout(this.calm); this.calm = setTimeout(() => { if (!this.closed) this.draw(); }, CALM_MS + 10);
    this.draw();
  }
  pan(dx, dy) { const s = this._scale(); this.x -= dx / s; this.y -= dy / s; this.own = true; this.draw(); }
  /** The marked place stays in sight on a map that the user has moved. */
  follow() {
    if (!this.own || this.mark === null) return;
    const [x, y] = this._screen(this.mark), W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    if (x < W * 0.12 || x > W * 0.88 || y < H * 0.12 || y > H * 0.88) { this.x = this.xy[2 * this.mark]; this.y = this.xy[2 * this.mark + 1]; this.draw(); }
  }
  show(i) { this.mark = i; this._place(); }
  near(px, py) {
    const { xy } = this, [x, y] = this._world(px, py);
    let best = null, d = (40 / this._scale()) ** 2;
    for (let i = this.from; i <= this.to; i++) { const a = xy[2 * i] - x, b = xy[2 * i + 1] - y, e = a * a + b * b; if (e < d) { d = e; best = i; } }
    return best;
  }

  _scale() { return TILE * 2 ** this.z; }
  _world(px, py) { const s = this._scale(); return [this.x + (px - this.canvas.clientWidth / 2) / s, this.y + (py - this.canvas.clientHeight / 2) / s]; }
  _screen(i) { const s = this._scale(); return [(this.xy[2 * i] - this.x) * s + this.canvas.clientWidth / 2, (this.xy[2 * i + 1] - this.y) * s + this.canvas.clientHeight / 2]; }
  _place() {
    const i = this.mark, p = i !== null && this.xy && i >= this.from && i <= this.to ? this._screen(i) : null;
    this.spot.hidden = !p || p[0] < 0 || p[1] < 0 || p[0] > this.canvas.clientWidth || p[1] > this.canvas.clientHeight;
    if (p) this.spot.style.transform = `translate(${p[0].toFixed(1)}px, ${p[1].toFixed(1)}px)`;
  }

  _fingers() {
    const c = this.canvas, f = new Map(), opt = { passive: false };
    let moved = 0, many = false;
    const at = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const touch = (p) => { const i = this.xy && this.near(...p); if (i !== null && i !== undefined) this.onTouch(i); };
    c.addEventListener('pointerdown', (e) => {
      try { c.setPointerCapture(e.pointerId); } catch { /* made-up event of a test */ }
      if (!f.size) { moved = 0; many = false; }
      f.set(e.pointerId, at(e));
      if (f.size > 1) many = true; else if (!this.full) touch(at(e));
    });
    c.addEventListener('pointermove', (e) => {
      const old = f.get(e.pointerId);
      if (!old) return;
      const p = at(e);
      moved += Math.hypot(p[0] - old[0], p[1] - old[1]);
      f.set(e.pointerId, p);
      if (f.size === 2) {
        const o = [...f].find(([id]) => id !== e.pointerId)[1];
        this.pan((p[0] - old[0]) / 2, (p[1] - old[1]) / 2);
        this.zoom(Math.min(1.5, Math.max(0.67, (Math.hypot(p[0] - o[0], p[1] - o[1]) || 1) / (Math.hypot(old[0] - o[0], old[1] - o[1]) || 1))), (p[0] + o[0]) / 2, (p[1] + o[1]) / 2);
      } else if (f.size === 1 && !many) { if (this.full) { if (moved > 6) this.pan(p[0] - old[0], p[1] - old[1]); } else touch(p); }
    });
    const up = (e) => { if (f.delete(e.pointerId) && e.type === 'pointerup' && this.full && !many && moved <= 6) touch(at(e)); };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    // two fingers belong to the map, one finger scrolls the page
    for (const t of ['touchstart', 'touchmove']) c.addEventListener(t, (e) => { if (e.touches.length > 1) e.preventDefault(); }, opt);
    c.addEventListener('wheel', (e) => { if (!this.full) return; e.preventDefault(); this.zoom(Math.exp(-e.deltaY * 0.0015), ...at(e)); }, opt);
  }

  // ---- background
  _key(l, z, x, y) { return `${l.id}/${z}/${x}/${y}`; }
  _load() {
    if (Date.now() < (this.calmAt ?? 0)) return;
    while (this.busy < AT_ONCE && this.want.length && !this.closed) {
      const { l, z, x, y, key } = this.want.shift();
      const had = this.cache.get(key);
      if (had && (had.img || had.busy || Date.now() - had.failed < 20000)) continue;
      const ctl = new AbortController();
      this.cache.set(key, { busy: ctl });
      this.busy++;
      (l.get ?? fetchTile)(l.url(z, x, y), ctl.signal, [z, x, y]).then((img) => { this.cache.set(key, { img: l.work ? l.work(z)(img) : img }); this.good++; this.bad = 0; })
        .catch(() => { if (ctl.signal.aborted) { this.cache.delete(key); return; } this.cache.set(key, { failed: Date.now() }); this.bad++; })
        .finally(() => { this.busy--; if (this.closed) return; if (this.bad === 0 || this.bad >= 4) this.onTrouble(this.bad > 0); this._retry(); this.draw(); this._load(); });
    }
  }
  /** Without a network: once more after a while, also if nobody touches the map. */
  _retry() { if (this.bad && !this.again) this.again = setTimeout(() => { this.again = null; if (this.canvas.isConnected && !this.closed) { this._pistes(); this.draw(); } }, 21000); }
  _tiles(ctx, W, H) {
    this.want = [];
    const [l0, t0] = this._world(0, 0), [r0, b0] = this._world(W, H), S = this._scale(), used = new Set();
    for (const l of this.base.layers) {
      const z = Math.min(l.max, Math.round(this.z) + (l.more ?? 0)), n = 2 ** z, size = S / n;
      if (z < (l.min ?? 0) || (l.id === 'p' && (this.ski.now || (!this.ski.failed && Date.now() - this.askedAt < PISTE_MS)))) continue;   // ready-made picture of the pistes: only until the data comes
      for (let y = Math.floor(t0 * n); y <= Math.floor(b0 * n); y++) for (let x = Math.floor(l0 * n); x <= Math.floor(r0 * n); x++) {
        if (x < 0 || y < 0 || x >= n || y >= n || (l.only && !l.only(z, x, y))) continue;
        const key = this._key(l, z, x, y), got = this.cache.get(key)?.img;
        used.add(key);
        // whole pixels, or thin gaps appear between the tiles
        const X0 = Math.round((x / n - l0) * S), Y0 = Math.round((y / n - t0) * S), X1 = Math.round((x / n - l0) * S + size), Y1 = Math.round((y / n - t0) * S + size);
        if (got) { ctx.drawImage(got, X0, Y0, X1 - X0, Y1 - Y0); continue; }
        this.want.push({ l, z, x, y, key, d: Math.hypot((x + 0.5) / n - this.x, (y + 0.5) / n - this.y) });
        // until it comes: the matching piece of a coarser tile
        for (let up = 1; up <= 5 && z - up >= 0; up++) {
          const k = this._key(l, z - up, x >> up, y >> up), p = this.cache.get(k)?.img;
          if (!p) continue;
          const q = p.width / 2 ** up;
          used.add(k);
          ctx.drawImage(p, (x % 2 ** up) * q, (y % 2 ** up) * q, q, q, X0, Y0, X1 - X0, Y1 - Y0);
          break;
        }
      }
    }
    this.want.sort((a, b) => a.d - b.d);
    // what has left the screen makes room for what is on it
    for (const [k, v] of this.cache) if (v.busy && !used.has(k)) v.busy.abort();
    if (this.cache.size > KEEP) for (const [k, v] of this.cache) { if (this.cache.size <= KEEP) break; if (!used.has(k) && !v.busy) this.cache.delete(k); }
    this._load();
  }

  draw() {
    if (this.waiting) return;
    this.waiting = true;
    requestAnimationFrame(() => { this.waiting = false; this._draw(); });
  }
  _draw() {
    const { canvas, xy, pts, kind, edge, from, to } = this, W = canvas.clientWidth, H = canvas.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (!W || !H || !xy || this.closed) return;
    const pw = Math.round(W * dpr), ph = Math.round(H * dpr);
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    const ctx = canvas.getContext('2d'), onMap = this.base.layers.length > 0;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (onMap) { ctx.fillStyle = '#e6edf3'; ctx.fillRect(0, 0, W, H); this._tiles(ctx, W, H); }

    const s = this._scale(), ox = W / 2 - this.x * s, oy = H / 2 - this.y * s, X = (i) => xy[2 * i] * s + ox, Y = (i) => xy[2 * i + 1] * s + oy;
    if (onMap) this.ski.lines(ctx, s, ox, oy, W, H, this.z, this.base !== BASES.ski);
    ctx.lineCap = ctx.lineJoin = 'round';
    /** tint = one colour for all (the light border that lifts the track off the map) */
    const pass = (want, width, tint) => {
      let key = null, lx = 0, ly = 0;
      for (let i = from; i < to; i++) {
        const lift = kind(i) !== 'run', c = tint ?? (lift ? LIFT : EDGE_STEPS[stepOf(edge(i) ?? 0)].color);
        if (lift !== want || !pts[i].ok) { if (key) ctx.stroke(); key = null; continue; }
        const x = X(i + 1), y = Y(i + 1);
        if (key !== c) {
          if (key) { ctx.lineTo(X(i), Y(i)); ctx.stroke(); }
          ctx.beginPath(); ctx.strokeStyle = c; ctx.lineWidth = width; lx = X(i); ly = Y(i); ctx.moveTo(lx, ly);
          key = c;
        }
        // points closer than half a pixel only cost time
        if (Math.abs(x - lx) + Math.abs(y - ly) < 0.5 && i < to - 1) continue;
        ctx.lineTo(x, y); lx = x; ly = y;
      }
      if (key) ctx.stroke();
    };
    if (onMap) { pass(true, 4.5, 'rgba(255,255,255,.75)'); pass(false, 7, '#fff'); }
    pass(true, onMap ? 2 : 1.5);
    pass(false, 4);

    const ink = '#0d2030';
    const dot = (i, fill) => { ctx.beginPath(); ctx.arc(X(i), Y(i), 5, 0, 7); ctx.fillStyle = fill; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = fill === '#fff' ? ink : '#fff'; ctx.stroke(); };
    for (const { i, kind } of this.spots) {
      if (i < from || i > to) continue;
      const x = X(i), y = Y(i), r = kind === 'hop' ? 5 : 8, fall = kind === 'fall';
      ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath();
      ctx.fillStyle = fall ? ink : '#fff'; ctx.fill(); ctx.lineWidth = kind === 'hop' ? 2 : 2.5; ctx.strokeStyle = fall ? '#fff' : ink; ctx.stroke();
    }
    dot(from, '#fff');
    dot(to, ink);

    const k = s * this.metre, m = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].filter((v) => v * k <= W * 0.4).pop() ?? 10, x0 = 8, y0 = H - 9;
    const bar = () => { ctx.beginPath(); ctx.moveTo(x0, y0 - 5); ctx.lineTo(x0, y0); ctx.lineTo(x0 + m * k, y0); ctx.lineTo(x0 + m * k, y0 - 5); ctx.stroke(); };
    const text = m >= 1000 ? `${m / 1000} km` : `${m} m`;
    ctx.lineCap = 'butt'; ctx.lineJoin = 'miter'; ctx.font = '600 12px -apple-system, "Segoe UI", sans-serif';
    if (onMap) { ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 4.5; bar(); ctx.lineJoin = 'round'; ctx.strokeText(text, x0 + 7 + m * k, y0); }
    ctx.strokeStyle = ink; ctx.lineWidth = 1.5; ctx.lineJoin = 'miter'; bar();
    ctx.fillStyle = ink; ctx.fillText(text, x0 + 7 + m * k, y0);
    // not under the buttons, the scale bar or the ends of the track
    if (onMap) this.ski.labels(ctx, s, ox, oy, W, H, this.z, [[W - 56, 0, W, 108], [W - 56, H - 108, W, H], [0, H - 26, x0 + m * k + 60, H], ...[from, to].map((i) => [X(i) - 9, Y(i) - 9, X(i) + 9, Y(i) + 9])]);
    this._place();
  }
}
