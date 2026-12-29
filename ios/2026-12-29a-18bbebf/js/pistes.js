// Pistes and lifts drawn on the flat map, with the number on every piste. The data of the last
// resorts stays in the phone: it works there again without a network.
import { covers, pisteQuery, readPistes, resortArea } from '../algorithms/pistes.js';
import { toPx, TILE } from '../algorithms/maptiles.js';

const URL_API = 'https://overpass-api.de/api/interpreter', STORE = 'em.pistes', FRESH = 21 * 864e5, KEEP = 3;
/** European colours of the pistes. */
const COLOR = { novice: '#1d8a43', easy: '#1560c8', intermediate: '#d2232e', advanced: '#1b1f24', expert: '#1b1f24', extreme: '#1b1f24', freeride: '#b36b00', '': '#6b7884' };
const INK = '#0d2030';

const load = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? []; } catch { return []; } };
let known = null;                 // [{area, at, runs, lifts}], newest first
let asked = null, askedAt = 0;    // one question at a time for the whole app

/** Slippy map coordinates 0..1 of all lines, once per resort. */
function prepare(r) {
  if (r.ready) return r;
  const conv = (o) => ({ ...o, lines: o.lines.map((l) => { const a = new Float64Array(l.length * 2); l.forEach((p, i) => { const q = toPx(p[0], p[1], 0); a[2 * i] = q[0] / TILE; a[2 * i + 1] = q[1] / TILE; }); return a; }) });
  Object.defineProperty(r, 'ready', { value: { runs: r.runs.map(conv), lifts: r.lifts.map(conv) }, enumerable: false });
  return r;
}

export class Pistes {
  constructor(onChange) { this.onChange = onChange; this.now = null; this.failed = false; }
  /** box: {s, w, n, e} of the track */
  need(box) {
    known ??= load();
    this.now = known.find((r) => covers(r.area, box)) ?? null;
    if (this.now) prepare(this.now);
    if (this.now && Date.now() - this.now.at < FRESH) return;
    if (asked || Date.now() - askedAt < 30000) { asked?.then(() => this._again(box)); return; }
    askedAt = Date.now();
    asked = this._ask(resortArea(box)).finally(() => { asked = null; });
    asked.then(() => this._again(box));
  }
  _again(box) {
    const r = known.find((x) => covers(x.area, box));
    this.failed = !r;
    if (r) this.now = prepare(r);
    this.onChange();
  }
  async _ask(area) {
    try {
      const res = await fetch(URL_API, { method: 'POST', body: new URLSearchParams({ data: pisteQuery(area) }), signal: AbortSignal.timeout?.(30000) });
      if (!res.ok) return;
      const json = await res.json();
      if (json.remark && !json.elements?.length) return;         // the server gave up
      known = [{ area, at: Date.now(), ...readPistes(json) }, ...known.filter((r) => r.area.join() !== area.join())].slice(0, KEEP);
      for (let n = known.length; n; n--) { try { localStorage.setItem(STORE, JSON.stringify(known.slice(0, n))); break; } catch { /* too big: keep fewer */ } }
    } catch { /* no network: tiles or the bare background */ }
  }

  /** Lines under the track. s, ox, oy: screen = world * s + o; soft: a photo or a full map lies below */
  lines(ctx, s, ox, oy, W, H, z, soft) {
    const d = this.now?.ready;
    if (!d) return;
    const path = (l) => { ctx.beginPath(); for (let i = 0; i < l.length; i += 2) { const x = l[i] * s + ox, y = l[i + 1] * s + oy; if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); } };
    const w = Math.max(2, Math.min(5, 2 + (z - 13) * 0.9));
    ctx.save();
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const r of d.runs) if (r.area) for (const l of r.lines) { path(l); ctx.globalAlpha = soft ? 0.2 : 0.17; ctx.fillStyle = COLOR[r.level]; ctx.fill(); }
    ctx.globalAlpha = 0.85;
    for (const r of d.runs) if (!r.area) for (const l of r.lines) {
      ctx.setLineDash(r.level === 'freeride' ? [w * 2, w * 2.2] : []);
      path(l);
      if (soft) { ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = w + 2; ctx.stroke(); }
      ctx.strokeStyle = COLOR[r.level]; ctx.lineWidth = w; ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (const r of d.lifts) for (const l of r.lines) {
      ctx.setLineDash([]);
      path(l);
      ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 4; ctx.stroke();
      ctx.strokeStyle = INK; ctx.lineWidth = 1.4; ctx.stroke();
      ctx.setLineDash([0, 13]); ctx.lineWidth = 4.5; ctx.stroke();          // the usual row of dots
    }
    ctx.restore();
  }

  /** Numbers on top of the track; every piste in sight gets at least one if there is room. */
  labels(ctx, s, ox, oy, W, H, z, keepOff = []) {
    const d = this.now?.ready;
    if (!d) return;
    const boxes = [...keepOff], hits = (b) => boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
    const names = z >= 14.7;
    ctx.save();
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.lineJoin = 'round';
    const put = (o, lift) => {
      const text = o.ref || (names ? o.name : ''), extra = names && o.ref && o.name && o.name !== o.ref ? o.name : '';
      if (!text) return;
      ctx.font = '700 12px -apple-system, "Segoe UI", sans-serif';
      const bw = Math.max(20, ctx.measureText(text).width + 10), bh = 20;
      ctx.font = '600 12px -apple-system, "Segoe UI", sans-serif';
      const nw = extra ? ctx.measureText(extra).width + 5 : 0;
      const mine = [];
      const at = (x, y, full) => {
        const b = [x - bw / 2 - 3, y - bh / 2 - 3, x + bw / 2 + 3 + (full ? nw : 0), y + bh / 2 + 3];
        if (b[0] < 0 || b[1] < 0 || b[2] > W || b[3] > H || hits(b) || mine.some((m) => Math.hypot(m[0] - x, m[1] - y) < 330)) return false;
        boxes.push(b); mine.push([x, y]);
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x - bw / 2, y - bh / 2, bw, bh, lift ? 4 : 10); else ctx.rect(x - bw / 2, y - bh / 2, bw, bh);
        ctx.fillStyle = lift ? '#fff' : COLOR[o.level]; ctx.strokeStyle = lift ? INK : '#fff'; ctx.lineWidth = lift ? 1.3 : 1.6;
        ctx.fill(); ctx.stroke();
        ctx.font = '700 12px -apple-system, "Segoe UI", sans-serif'; ctx.fillStyle = lift ? INK : '#fff';
        ctx.fillText(text, x - ctx.measureText(text).width / 2, y + 0.5);
        if (full && extra) { ctx.font = '600 12px -apple-system, "Segoe UI", sans-serif'; ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(255,255,255,.92)'; ctx.strokeText(extra, x + bw / 2 + 4, y + 0.5); ctx.fillStyle = lift ? INK : COLOR[o.level]; ctx.fillText(extra, x + bw / 2 + 4, y + 0.5); }
        return true;
      };
      if (o.area) {                                            // middle of the area's outline
        for (const l of o.lines) { let x = 0, y = 0; for (let i = 0; i < l.length; i += 2) { x += l[i]; y += l[i + 1]; } x = (2 * x * s) / l.length + ox; y = (2 * y * s) / l.length + oy; at(x, y, true) || at(x, y, false); }
        return;
      }
      for (const full of extra ? [true, false] : [false]) {
        for (const l of o.lines) {
          // places every 24 pixels, from the middle of the line outwards
          const p = [];
          for (let i = 2; i < l.length; i += 2) {
            const x0 = l[i - 2] * s + ox, y0 = l[i - 1] * s + oy, x1 = l[i] * s + ox, y1 = l[i + 1] * s + oy;
            if (Math.max(x0, x1) < 0 || Math.min(x0, x1) > W || Math.max(y0, y1) < 0 || Math.min(y0, y1) > H) continue;
            const n = Math.min(400, Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 24)));
            for (let k = 0; k < n; k++) p.push([x0 + ((x1 - x0) * (k + 0.5)) / n, y0 + ((y1 - y0) * (k + 0.5)) / n]);
          }
          const m = p.length >> 1;
          for (let k = 0; k <= p.length; k++) { const q = p[m + (k % 2 ? (k + 1) >> 1 : -(k >> 1))]; if (q) at(q[0], q[1], full); }
        }
        if (mine.length) break;
      }
    };
    for (const r of d.runs) if (r.ref) put(r, false);
    for (const r of d.lifts) put(r, true);
    for (const r of d.runs) if (!r.ref) put(r, false);
    ctx.restore();
  }
}
