// Lightweight canvas strip chart for live IMU data (no dependencies).
export class StripChart {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{series:{label:string,color:string}[], range:[number,number], windowS:number, unit:string}} o
   */
  constructor(canvas, { series, range, windowS = 8, unit = '' }) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.series = series;
    this.range = range;
    this.autoRange = range.slice();
    this.windowS = windowS;
    this.unit = unit;
    this.cap = 4096;
    this.t = new Float64Array(this.cap);
    this.v = series.map(() => new Float32Array(this.cap));
    this.head = 0;
    this.len = 0;
    this.dirty = true;
  }
  clear() { this.head = 0; this.len = 0; this.dirty = true; }
  push(tMs, values) {
    // time went back by more than a clock correction: the older points no longer fit in
    if (this.len && tMs < this.t[(this.head - 1 + this.cap) % this.cap] - 1000) this.clear();
    this.t[this.head] = tMs;
    for (let i = 0; i < values.length; i++) this.v[i][this.head] = values[i];
    this.head = (this.head + 1) % this.cap;
    this.len = Math.min(this.cap, this.len + 1);
    this.dirty = true;
  }
  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.c.clientWidth * dpr), h = Math.round(this.c.clientHeight * dpr);
    if (this.c.width !== w || this.c.height !== h) { this.c.width = w; this.c.height = h; }
    return dpr;
  }
  draw() {
    if (!this.dirty) return;
    this.dirty = false;
    const dpr = this._resize();
    const { ctx } = this;
    const W = this.c.width, H = this.c.height;
    ctx.clearRect(0, 0, W, H);
    if (!this.len) return;
    const last = this.t[(this.head - 1 + this.cap) % this.cap];
    const t0 = last - this.windowS * 1000;
    // auto range (expand only, symmetric bounds stay readable)
    let lo = this.range[0], hi = this.range[1];
    for (let k = 0; k < this.len; k++) {
      const i = (this.head - 1 - k + this.cap) % this.cap;
      if (this.t[i] < t0) break;
      for (const arr of this.v) { if (arr[i] < lo) lo = arr[i]; if (arr[i] > hi) hi = arr[i]; }
    }
    const pad = 4 * dpr;
    const y = (val) => H - pad - ((val - lo) / (hi - lo)) * (H - 2 * pad);
    const x = (tt) => ((tt - t0) / (this.windowS * 1000)) * W;
    // grid + zero
    ctx.strokeStyle = '#e9f0f6';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let s = 1; s < this.windowS; s++) { const xx = Math.round(x(last - s * 1000)) + 0.5; ctx.moveTo(xx, 0); ctx.lineTo(xx, H); }
    ctx.stroke();
    if (lo < 0 && hi > 0) {
      ctx.strokeStyle = '#b9c6d2';
      ctx.beginPath(); ctx.moveTo(0, Math.round(y(0)) + 0.5); ctx.lineTo(W, Math.round(y(0)) + 0.5); ctx.stroke();
    }
    ctx.lineWidth = 1.6 * dpr;
    ctx.lineJoin = 'round';
    this.series.forEach((s, si) => {
      ctx.strokeStyle = s.color;
      ctx.beginPath();
      let started = false, prevT = null;
      for (let k = this.len - 1; k >= 0; k--) {
        const i = (this.head - 1 - k + this.cap) % this.cap;
        const tt = this.t[i];
        if (tt < t0) continue;
        const gap = prevT !== null && tt - prevT > 150;
        if (!started || gap) { ctx.moveTo(x(tt), y(this.v[si][i])); started = true; }
        else ctx.lineTo(x(tt), y(this.v[si][i]));
        prevT = tt;
      }
      ctx.stroke();
    });
    ctx.fillStyle = '#566877';
    ctx.font = `${12 * dpr}px -apple-system, "Segoe UI", sans-serif`;
    ctx.fillText(`${hi.toFixed(hi >= 10 ? 0 : 1)} ${this.unit}`, 0, 12 * dpr);
    ctx.fillText(`${lo.toFixed(Math.abs(lo) >= 10 ? 0 : 1)}`, 0, H - 4 * dpr);
  }
}

/** Static line chart for session review (edge angle over time, turn markers). */
export function drawSessionChart(canvas, { t, series, markers = [], unit = '' }) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!t.length) return;
  let lo = Infinity, hi = -Infinity;
  for (const s of series) for (const v of s.values) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const m = Math.max(Math.abs(lo), Math.abs(hi), 1);
  lo = -m; hi = m;
  const t0 = t[0], t1 = t[t.length - 1];
  const x = (tt) => ((tt - t0) / (t1 - t0 || 1)) * W;
  const top = 20 * dpr;   // room for the scale label
  const y = (v) => H - 2 * dpr - ((v - lo) / (hi - lo)) * (H - top - 2 * dpr);
  ctx.fillStyle = '#e9f0f6';
  for (const mk of markers) ctx.fillRect(x(mk.t0), top, Math.max(1, x(mk.t1) - x(mk.t0)), H - top);
  ctx.strokeStyle = '#b9c6d2';
  ctx.beginPath(); ctx.moveTo(0, y(0)); ctx.lineTo(W, y(0)); ctx.stroke();
  ctx.lineWidth = 1.4 * dpr;
  for (const s of series) {
    ctx.strokeStyle = s.color;
    ctx.beginPath();
    const step = Math.max(1, Math.floor(s.values.length / (W * 1.5)));
    for (let i = 0; i < s.values.length; i += step) {
      const tt = s.t ? s.t[i] : t[i];
      if (i === 0) ctx.moveTo(x(tt), y(s.values[i])); else ctx.lineTo(x(tt), y(s.values[i]));
    }
    ctx.stroke();
  }
  ctx.fillStyle = '#566877';
  ctx.font = `${12 * dpr}px -apple-system, "Segoe UI", sans-serif`;
  ctx.fillText(`±${m.toFixed(0)} ${unit}`, 0, 12 * dpr);
}
