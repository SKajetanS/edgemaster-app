// Drawing of the recorded track: north up, same scale in both directions, no background map
// (works without a network and tells no server where the user is; the topographic map is in map3d.js).

/** Edge angle steps, one hue from light to dark. */
export const EDGE_STEPS = [
  { from: 0, color: '#86bdb4', label: 'do 20°' },
  { from: 20, color: '#3f978b', label: '20–40°' },
  { from: 40, color: '#0f6a60', label: '40–60°' },
  { from: 60, color: '#06312d', label: 'ponad 60°' },
];
export const LIFT = '#a9b7c3';
const stepOf = (v) => EDGE_STEPS.reduce((k, s, i) => (v >= s.from ? i : k), 0);

/**
 * @param {object[]} pts   analyzeTrack().pts
 * @param {object} o  kind(i): 'run'|'lift'|'rest', edge(i): degrees | null, from/to: part to show
 * @returns {{near:(x:number, y:number) => number|null, at:(i:number) => [number, number]|null}}
 *   near: point closest to a position in CSS pixels; at: where point i is drawn (null: not shown)
 */
export function drawTrack(canvas, pts, { kind, edge, from = 0, to = pts.length - 1 }) {
  const dpr = window.devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = from; i <= to; i++) { const p = pts[i]; x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
  const M = 18, B = 30;                                  // margins; B leaves room for the scale bar
  const k = Math.min((W - 2 * M) / Math.max(x1 - x0, 40), (H - M - B - 6) / Math.max(y1 - y0, 40));
  const X = (p) => W / 2 + (p.x - (x0 + x1) / 2) * k, Y = (p) => (M + H - B) / 2 - (p.y - (y0 + y1) / 2) * k;

  ctx.lineCap = ctx.lineJoin = 'round';
  const pass = (want, width) => {
    let key = null;
    for (let i = from; i < to; i++) {
      const lift = kind(i) !== 'run', c = lift ? LIFT : EDGE_STEPS[stepOf(edge(i) ?? 0)].color;
      if (lift !== want || !pts[i].ok) { if (key) ctx.stroke(); key = null; continue; }
      if (key !== c) {
        if (key) ctx.stroke();
        ctx.beginPath(); ctx.strokeStyle = c; ctx.lineWidth = width; ctx.moveTo(X(pts[i]), Y(pts[i]));
        key = c;
      }
      ctx.lineTo(X(pts[i + 1]), Y(pts[i + 1]));
    }
    if (key) ctx.stroke();
  };
  pass(true, 1.5);
  pass(false, 4);

  const ink = '#0d2030';
  const dot = (p, r, fill) => { ctx.beginPath(); ctx.arc(X(p), Y(p), r, 0, 7); ctx.fillStyle = fill; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = fill === '#fff' ? ink : '#fff'; ctx.stroke(); };
  dot(pts[from], 5, '#fff');
  dot(pts[to], 5, ink);

  const m = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].filter((v) => v * k <= W * 0.4).pop() ?? 10;
  ctx.strokeStyle = ink; ctx.lineWidth = 1.5; ctx.lineCap = 'butt';
  ctx.beginPath(); ctx.moveTo(1, H - 9); ctx.lineTo(1, H - 4); ctx.lineTo(1 + m * k, H - 4); ctx.lineTo(1 + m * k, H - 9); ctx.stroke();
  ctx.fillStyle = '#526473'; ctx.font = '12px -apple-system, "Segoe UI", sans-serif';
  ctx.fillText(m >= 1000 ? `${m / 1000} km` : `${m} m`, 7 + m * k, H - 4);

  const near = (px, py) => {
    let best = null, d = 40 * 40;
    for (let i = from; i <= to; i++) { const e = (X(pts[i]) - px) ** 2 + (Y(pts[i]) - py) ** 2; if (e < d) { d = e; best = i; } }
    return best;
  };
  return { near, at: (i) => (i >= from && i <= to ? [X(pts[i]), Y(pts[i])] : null) };
}
