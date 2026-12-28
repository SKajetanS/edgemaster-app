// The recorded track on a topographic map in 3D. Opened by a tap only, because loading the map
// tells the map servers which area is being looked at.
//
//  * heights: "Terrain Tiles" (AWS open data, Terrarium PNG: height = R*256 + G + B/256 - 32768)
//  * map:     OpenTopoMap, with the pistes and lifts of OpenSnowMap on top
// The track is laid on the terrain: the height of the phone is not used. True scale in all axes.
import { mat4 } from './boot3d.js';
import { EDGE_STEPS, LIFT } from './map.js';
import { HEIGHTS, PISTES, TOPO, fetchTile } from './tiles.js';
import { TILE, areaOf, fromLocal, toLatLon, toLocal, toPx } from '../algorithms/maptiles.js';

const RAD = Math.PI / 180;
const CREDIT = 'Mapa: © OpenStreetMap, SRTM, <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA), <a href="https://www.opensnowmap.org" target="_blank" rel="noopener">OpenSnowMap</a>. Wysokości: Mapzen, AWS Terrain Tiles.';

/** Loads all tiles of an area; draw(image, x, y) in pixels of the area. @returns share that worked */
async function tiles(url, a, draw, signal, step) {
  const list = [];
  for (let x = Math.floor(a.l / TILE); x * TILE < a.r; x++) for (let y = Math.floor(a.t / TILE); y * TILE < a.d; y++) list.push([x, y]);
  const n = list.length;
  let good = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let q; (q = list.shift());) {
      try {
        const img = await fetchTile(url(a.z, ...q), signal);
        draw(img, q[0] * TILE - a.l, q[1] * TILE - a.t);
        img.close?.();
        good++;
      } catch (e) { if (signal.aborted) throw e; }
      step(1 / n);
    }
  }));
  return good / n;
}
const canvas2d = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c.getContext('2d', { willReadFrequently: true }); };

/** Heights of the area as a function of the share (0..1) from its left and top edge. */
async function loadHeights(area, signal, step) {
  const k = 2 ** Math.max(0, area.z - 14), a = { z: Math.min(area.z, 14), l: area.l / k, t: area.t / k, r: area.r / k, d: area.d / k };
  const g = canvas2d(a.r - a.l + 1, a.d - a.t + 1), W = g.canvas.width, H = g.canvas.height;
  g.imageSmoothingEnabled = false;
  // whole pixels only: a blend of two colours would be a wrong height
  if (await tiles(HEIGHTS, a, (img, x, y) => g.drawImage(img, Math.round(x), Math.round(y)), signal, step) < 1) throw new Error('brak danych o wysokości');
  const d = g.getImageData(0, 0, W, H).data, h = new Float32Array(W * H);
  for (let i = 0; i < h.length; i++) h[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
  return (u, v) => {
    const x = Math.min(W - 1.001, Math.max(0, u * (W - 1))), y = Math.min(H - 1.001, Math.max(0, v * (H - 1))), i = Math.floor(x), j = Math.floor(y), p = x - i, q = y - j, o = j * W + i;
    return (h[o] * (1 - p) + h[o + 1] * p) * (1 - q) + (h[o + W] * (1 - p) + h[o + W + 1] * p) * q;
  };
}

/** Without the topographic map: own contour lines, every 20 m and thicker every 100 m. */
function drawContours(g, height) {
  const W = g.canvas.width, H = g.canvas.height, img = g.createImageData(W, H), row = new Float32Array(W);
  let above = null;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) row[x] = height(x / W, y / H);
    for (let x = 0; x < W; x++) {
      const h = row[x], l = x ? row[x - 1] : h, t = above ? above[x] : h, crosses = (s) => Math.floor(h / s) !== Math.floor(l / s) || Math.floor(h / s) !== Math.floor(t / s);
      const c = crosses(100) ? [176, 122, 74] : crosses(20) ? [216, 186, 156] : [243, 246, 248];
      img.data.set([...c, 255], (y * W + x) * 4);
    }
    above = row.slice();
  }
  g.putImageData(img, 0, 0);
}

// ------------------------------------------------------------------ WebGL
const LAND_VS = 'attribute vec3 aPos; attribute vec4 aTex; uniform mat4 uVP; varying vec4 vT; void main() { vT = aTex; gl_Position = uVP * vec4(aPos, 1.0); }';
const LAND_FS = 'precision mediump float; varying vec4 vT; uniform sampler2D uMap; void main() { vec3 c = vT.w > 0.5 ? vec3(0.72, 0.77, 0.82) : texture2D(uMap, vT.xy).rgb; gl_FragColor = vec4(c * vT.z, 1.0); }';
// strip of constant width on the screen; pulled a little towards the eye so that it lies on the ground
const LINE_VS = `attribute vec3 aPos; attribute vec4 aDir; attribute vec3 aCol; uniform mat4 uVP; uniform vec2 uSize; uniform float uWidth; varying vec3 vC;
void main() {
  vec4 a = uVP * vec4(aPos, 1.0), b = uVP * vec4(aDir.xyz, 1.0);
  vec2 d = (b.xy / max(b.w, 1.0) - a.xy / max(a.w, 1.0)) * uSize * sign(aDir.w);
  d = dot(d, d) < 1e-6 ? vec2(1.0, 0.0) : normalize(d);
  float s = abs(aDir.w) > 1.5 ? 1.0 : -1.0;
  a.xy += (vec2(-d.y, d.x) * s * uWidth - d * sign(aDir.w) * uWidth * 0.5) / uSize * a.w;
  a.z -= 0.0012 * a.w; vC = aCol; gl_Position = a;
}`;
const LINE_FS = 'precision mediump float; varying vec3 vC; uniform vec4 uTint; void main() { gl_FragColor = vec4(mix(vC, uTint.rgb, uTint.a > 1.0 ? 1.0 : 0.0), min(uTint.a, 1.0)); }';
const hex = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16) / 255);

class Terrain {
  constructor(canvas) {
    const gl = this.gl = canvas.getContext('webgl2', { antialias: true }) ?? canvas.getContext('webgl', { antialias: true });
    if (!gl) throw new Error('ten telefon nie obsługuje grafiki 3D');
    this.land = this.program(LAND_VS, LAND_FS, ['aPos', 'aTex']);
    this.line = this.program(LINE_VS, LINE_FS, ['aPos', 'aDir', 'aCol']);
  }
  program(vs, fs, attrs) {
    const { gl } = this, p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    attrs.forEach((a, i) => gl.bindAttribLocation(p, i, a));
    gl.linkProgram(p);
    return { p, u: new Proxy({}, { get: (o, k) => (o[k] ??= gl.getUniformLocation(p, k)) }) };
  }
  buffer(data, target = this.gl.ARRAY_BUFFER) { const { gl } = this, b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; }

  /** pos(u, v): local metres with the height; N x N points, with a side wall down to `floor`. */
  setLand(pos, floor, image) {
    const { gl } = this, N = 220, v = [], idx = [];
    const P = Array.from({ length: N * N }, (_, i) => pos((i % N) / (N - 1), Math.floor(i / N) / (N - 1)));
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = P[j * N + Math.max(0, i - 1)], b = P[j * N + Math.min(N - 1, i + 1)], c = P[Math.max(0, j - 1) * N + i], d = P[Math.min(N - 1, j + 1) * N + i], p = P[j * N + i];
      // the map has its own relief shading: only a light touch of sun from the north-west
      const sx = (b[2] - a[2]) / (b[0] - a[0]), sy = (d[2] - c[2]) / (d[1] - c[1]), l = (0.5 * sx - 0.5 * sy + 0.75) / Math.hypot(sx, sy, 1);
      v.push(...p, i / (N - 1), j / (N - 1), Math.min(1.08, 0.80 + 0.30 * Math.max(0, l)), 0);
      if (i < N - 1 && j < N - 1) { const o = j * N + i; idx.push(o, o + N, o + 1, o + 1, o + N, o + N + 1); }
    }
    const wall = (list, shade) => {
      list.forEach((k, i) => {
        const o = v.length / 7;
        v.push(...P[k], 0, 0, shade, 1, P[k][0], P[k][1], floor, 0, 0, shade * 0.86, 1);
        if (i) idx.push(o - 2, o - 1, o, o, o - 1, o + 1);
      });
    };
    const S = Array.from({ length: N }, (_, i) => i);
    wall(S, 1.08); wall(S.map((i) => (N - 1) * N + i), 0.94); wall(S.map((i) => i * N), 1.02); wall(S.map((i) => i * N + N - 1), 0.88);
    for (const b of [this.vb, this.ib]) if (b) gl.deleteBuffer(b);
    if (this.map) gl.deleteTexture(this.map);
    this.vb = this.buffer(new Float32Array(v));
    this.ib = this.buffer(new Uint16Array(idx), gl.ELEMENT_ARRAY_BUFFER);
    this.count = idx.length;
    gl.bindTexture(gl.TEXTURE_2D, this.map = gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    const mip = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    if (mip) gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  }

  /** Pieces [[x, y, z], [x, y, z], colour, lift]. */
  setLine(parts) {
    const make = (list) => {
      const v = [];
      for (const [a, b, c] of list) for (const [p, q, e, s] of [[a, b, 1, 1], [a, b, 1, 2], [b, a, -1, 2], [b, a, -1, 2], [b, a, -1, 1], [a, b, 1, 1]]) v.push(...p, ...q, e * s, ...c);
      return { b: this.buffer(new Float32Array(v)), n: v.length / 10 };
    };
    for (const l of this.lines ?? []) this.gl.deleteBuffer(l.b);
    this.lines = [make(parts.filter((p) => p[3])), make(parts.filter((p) => !p[3]))];
  }

  draw(vp, w, h, dpr) {
    const { gl } = this;
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.86, 0.915, 0.96, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const attrs = (b, list, stride) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); list.reduce((o, n, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride * 4, o * 4); return o + n; }, 0); };
    gl.disableVertexAttribArray(2);
    gl.useProgram(this.land.p);
    gl.uniformMatrix4fv(this.land.u.uVP, false, vp);
    attrs(this.vb, [3, 4], 7);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ib);
    gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    gl.useProgram(this.line.p);
    gl.uniformMatrix4fv(this.line.u.uVP, false, vp);
    gl.uniform2f(this.line.u.uSize, w / 2, h / 2);
    gl.depthMask(false);
    const pass = (l, width, tint, hidden) => {
      if (!l.n) return;
      attrs(l.b, [3, 4, 3], 10);
      gl.depthFunc(hidden ? gl.GREATER : gl.LEQUAL);
      gl.uniform1f(this.line.u.uWidth, width * dpr);
      gl.uniform4f(this.line.u.uTint, ...tint);
      gl.drawArrays(gl.TRIANGLES, 0, l.n);
    };
    const [lift, run] = this.lines;
    pass(lift, 1.4, [0.28, 0.36, 0.44, 2], false);
    pass(run, 1.2, [0, 0, 0, 0.3], true);              // behind a ridge
    pass(run, 3.6, [1, 1, 1, 2], false);
    pass(run, 2.2, [0, 0, 0, 1], false);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
  }
}

// ------------------------------------------------------------------ the view
/**
 * Opens the map over the whole screen.
 * @param {object} o  track: analyzeTrack(), pts: estimatePath(), kinds, edges: per point, from/to: part to show,
 *   title, read(i): text for a point, onSeek(i), onPlay(): start/stop the replay,
 *   onRate(): next speed of the replay, returns its label, onClose(), onRetry(),
 *   live: the recording is still running: no replay, the track grows through update()
 * @returns {{show:(i:number|null)=>void, playing:(on:boolean)=>void, update:(o:object)=>void, close:()=>void}}
 */
export function openMap3d({ track, pts, kinds, edges, from, to, title, read, rate, onSeek, onPlay, onRate, onClose, onRetry, live = false }) {
  const box = document.createElement('div');
  box.className = 'm3';
  box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', `Mapa 3D, ${title}`);
  box.innerHTML = `<canvas></canvas><i class="spot" hidden></i>
    <div class="m3-top"><button class="m3-btn m3-close">Zamknij</button><button class="m3-btn m3-north" aria-label="Ustaw północ u góry"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 7 12h10Z" fill="#c2372e"/><path d="M12 22 7 12h10Z" fill="#a9b7c3"/></svg></button></div>
    <div class="m3-msg" role="status"><b>Pobieram mapę</b><div class="progress"><div class="bar"></div></div></div>
    <div class="m3-low"><div class="m3-row">${live ? '' : `<button class="rp-play m3-play" aria-label="Odtwórz"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="p" d="M7 4v16l13-8Z"/><path class="s" d="M6 4h4.500v16H6ZM13.500 4H18v16h-4.500Z"/></svg></button>`}<div class="m3-info"><b></b><span></span></div>${live ? '' : '<button class="m3-btn m3-rate" aria-label="Tempo"></button>'}</div>
    <input type="range" class="rp-pos" min="${from}" max="${to}" step="1" aria-label="Miejsce na trasie"><p class="m3-credit">${CREDIT}</p></div>`;
  document.body.append(box);
  document.documentElement.classList.add('m3-open');
  const $ = (s) => box.querySelector(s), canvas = $('canvas'), spot = $('.spot'), pos = $('.rp-pos'), msg = $('.m3-msg');
  $('.m3-info b').textContent = title;
  const ctl = new AbortController();
  let gl = null, vp = null, ground = null, cur = null, dirty = true, alive = true, raf = 0;
  let loading = false, tried = 0;
  const cam = { x: 0, y: 0, z: 0, az: 0, tilt: 34 * RAD, dist: 1000 }, limits = { min: 80, max: 20000, x: [0, 0], y: [0, 0] };

  const close = () => {
    if (!alive) return;
    alive = false;
    ctl.abort(); cancelAnimationFrame(raf); removeEventListener('keydown', key);
    gl?.gl.getExtension('WEBGL_lose_context')?.loseContext();
    document.documentElement.classList.remove('m3-open');
    box.remove(); onClose();
  };
  const key = (e) => { if (e.key === 'Escape') close(); };
  addEventListener('keydown', key);
  $('.m3-close').addEventListener('click', close);
  $('.m3-north').addEventListener('click', () => { cam.az = 0; dirty = true; });
  if (!live) {
    $('.m3-play').addEventListener('click', onPlay);
    $('.m3-rate').textContent = rate;
    $('.m3-rate').addEventListener('click', () => { $('.m3-rate').textContent = onRate(); });
  }
  pos.addEventListener('input', () => onSeek(Number(pos.value)));

  // camera: circles around a point on the ground; az = direction of view, 0 = to the north
  const project = (p) => { const m = vp, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15]; return w <= 0 ? null : [((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w + 1) / 2 * canvas.clientWidth, (1 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) / 2 * canvas.clientHeight]; };
  const at = (i) => [pts[i].x, pts[i].y, ground(pts[i].x, pts[i].y) + 3];
  const info = () => { if (cur !== null) $('.m3-info span').textContent = `${read(cur)}${ground ? `, ${ground(pts[cur].x, pts[cur].y).toFixed(0)} m n.p.m.` : ''}`; };
  const place = () => {
    const q = cur !== null && vp ? project(at(cur)) : null;
    spot.hidden = !q;
    if (q) spot.style.transform = `translate(${q[0].toFixed(1)}px, ${q[1].toFixed(1)}px)`;
  };
  const frame = () => {
    if (!alive) return;
    raf = requestAnimationFrame(frame);
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5), W = Math.round(canvas.clientWidth * dpr), H = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; dirty = true; }
    if (!dirty || !W || !H) return;
    dirty = false;
    cam.tilt = Math.min(88 * RAD, Math.max(8 * RAD, cam.tilt));
    cam.dist = Math.min(limits.max, Math.max(limits.min, cam.dist));
    cam.x = Math.min(limits.x[1], Math.max(limits.x[0], cam.x)); cam.y = Math.min(limits.y[1], Math.max(limits.y[0], cam.y));
    cam.z = ground(cam.x, cam.y);
    const c = Math.cos(cam.tilt), eye = [cam.x - Math.sin(cam.az) * c * cam.dist, cam.y - Math.cos(cam.az) * c * cam.dist, cam.z + Math.sin(cam.tilt) * cam.dist];
    eye[2] = Math.max(eye[2], ground(eye[0], eye[1]) + 25);        // never under the ground
    vp = mat4.mul(mat4.perspective(42 * RAD, W / H, Math.max(5, cam.dist * 0.02), cam.dist * 3 + limits.max * 2), mat4.lookAt(eye, [cam.x, cam.y, cam.z], [0, 0, 1]));
    gl.draw(vp, W, H, dpr);
    $('.m3-north svg').style.transform = `rotate(${(-cam.az / RAD).toFixed(1)}deg)`;
    place();
  };

  // one finger turns and tilts, two move and zoom; a tap on the track goes there
  const fingers = new Map();
  let moved = 0;
  const pan = (dx, dy) => { const k = (cam.dist * 2 * Math.tan(21 * RAD)) / canvas.clientHeight, s = Math.sin(cam.az), c = Math.cos(cam.az), f = dy / Math.max(0.35, Math.sin(cam.tilt)); cam.x += (-dx * c + f * s) * k; cam.y += (dx * s + f * c) * k; };
  canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture?.(e.pointerId); if (!fingers.size) moved = 0; fingers.set(e.pointerId, [e.clientX, e.clientY]); });
  canvas.addEventListener('pointermove', (e) => {
    const old = fingers.get(e.pointerId);
    if (!old || !ground) return;
    const now = [e.clientX, e.clientY], dx = now[0] - old[0], dy = now[1] - old[1];
    moved += Math.hypot(dx, dy);
    if (fingers.size === 1) {
      if (e.shiftKey || e.buttons === 2) pan(dx, dy);
      else { cam.az += dx * 0.006; cam.tilt += dy * 0.005; }
    } else {
      const other = [...fingers].find(([id]) => id !== e.pointerId)[1], v0 = [old[0] - other[0], old[1] - other[1]], v1 = [now[0] - other[0], now[1] - other[1]];
      cam.dist *= Math.min(1.5, Math.max(0.67, (Math.hypot(...v0) || 1) / (Math.hypot(...v1) || 1)));
      cam.az -= Math.atan2(v0[0] * v1[1] - v0[1] * v1[0], v0[0] * v1[0] + v0[1] * v1[1]);
      pan(dx / 2, dy / 2);
    }
    fingers.set(e.pointerId, now);
    dirty = true;
  });
  const up = (e) => {
    if (!fingers.delete(e.pointerId) || e.type !== 'pointerup' || fingers.size || moved > 8 || !vp) return;
    const r = canvas.getBoundingClientRect();
    let best = null, d = 28 * 28;
    for (let i = from; i <= to; i += 2) { const q = pts[i].ok && project(at(i)); if (!q) continue; const k = (q[0] - e.clientX + r.left) ** 2 + (q[1] - e.clientY + r.top) ** 2; if (k < d) { d = k; best = i; } }
    if (best !== null) onSeek(best);
  };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); cam.dist *= Math.exp(e.deltaY * 0.0012); dirty = true; }, { passive: false });

  // pieces of at least 3 m; colours as in the flat map
  const setLine = () => {
    const rgb = EDGE_STEPS.map((s) => hex(s.color)), grey = hex(LIFT), parts = [];
    for (let i = from + 1, j = from; i <= to; i++) {
      if (!pts[i].ok || !pts[j].ok) { j = i; continue; }
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 3 && i < to) continue;
      const lift = kinds[i] !== 'run', e = edges[i] ?? 0;
      parts.push([at(j), at(i), lift ? grey : rgb[EDGE_STEPS.reduce((k, s, n) => (e >= s.from ? n : k), 0)], lift]);
      j = i;
    }
    gl.setLine(parts);
    dirty = true;
  };
  /** more = the track of a running recording has reached the edge of the loaded map */
  const load = async (more = false) => {
    const o = track.origin, part = pts.slice(from, to + 1), top = part[0], end = part[part.length - 1], good = part.filter((p) => p.ok);
    // room for the next minutes of a running recording
    if (live) for (const [x, y] of [[-600, -600], [600, 600]]) good.push({ x: end.x + x, y: end.y + y });
    const area = areaOf(o, good), W = area.r - area.l, H = area.d - area.t, bar = $('.bar');
    let done = 0;
    const step = (k) => { done += k / 3; bar.style.width = `${Math.min(100, done * 100).toFixed(0)}%`; };
    const g = canvas2d(W, H), over = canvas2d(W, H);
    const [height, map] = await Promise.all([
      loadHeights(area, ctl.signal, step),
      tiles(TOPO, area, (img, x, y) => g.drawImage(img, Math.round(x), Math.round(y)), ctl.signal, step),
      tiles(PISTES, area, (img, x, y) => over.drawImage(img, Math.round(x), Math.round(y)), ctl.signal, step),
    ]);
    if (!alive) return;
    if (map < 0.7) drawContours(g, height);
    g.drawImage(over.canvas, 0, 0);
    if (!more) gl = new Terrain(canvas);
    ground = (x, y) => { const [px, py] = toPx(...fromLocal(o, x, y), area.z); return height((px - area.l) / W, (py - area.t) / H); };
    let low = Infinity;
    const pos3 = (u, v) => { const h = height(u, v); low = Math.min(low, h); return [...toLocal(o, ...toLatLon(area.l + u * W, area.t + v * H, area.z)), h]; };
    for (let u = 0; u <= 1; u += 0.02) for (let v = 0; v <= 1; v += 0.02) pos3(u, v);
    const a = pos3(0, 1), b = pos3(1, 0), size = Math.hypot(b[0] - a[0], b[1] - a[1]);
    gl.setLand(pos3, low - size * 0.04, g.canvas);
    limits.x = [a[0], b[0]]; limits.y = [a[1], b[1]]; limits.max = size * 2.2;
    setLine();
    if (more) return;                              // the view stays as it is
    // first look: up the slope, everything in the picture
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of part) if (p.ok) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
    cam.x = (x0 + x1) / 2; cam.y = (y0 + y1) / 2;
    const [hi, lo] = ground(top.x, top.y) >= ground(end.x, end.y) ? [top, end] : [end, top];
    cam.az = Math.hypot(hi.x - lo.x, hi.y - lo.y) > 150 ? Math.atan2(hi.x - lo.x, hi.y - lo.y) : 0;
    cam.dist = Math.max(500, 1.75 * Math.hypot(x1 - x0, y1 - y0)) / Math.min(1, 1.35 * canvas.clientWidth / canvas.clientHeight + 0.25);
    msg.hidden = true;
    info();
    if (map < 0.7) { $('.m3-credit').textContent = 'Mapa topograficzna jest teraz niedostępna, poziomice co 20 m narysowała aplikacja. Wysokości: Mapzen, AWS Terrain Tiles.'; }
    frame();
  };
  /** The map servers are asked again only near the edge, and after a failure not before half a minute. */
  const extend = async () => {
    const p = pts[to], m = 120;
    if (loading || !ground || Date.now() - tried < 30000 || (p.x > limits.x[0] + m && p.x < limits.x[1] - m && p.y > limits.y[0] + m && p.y < limits.y[1] - m)) return;
    loading = true; tried = Date.now();
    try { await load(true); tried -= 20000; } catch { /* the old map stays */ } finally { loading = false; }
  };
  load().catch((e) => {
    if (!alive) return;
    msg.innerHTML = '<b>Nie udało się pobrać mapy</b><p></p><button class="btn">Spróbuj ponownie</button>';
    msg.querySelector('p').textContent = navigator.onLine === false ? 'Telefon nie ma teraz internetu.' : `Sprawdź internet w telefonie (${e.message}).`;
    msg.querySelector('button').addEventListener('click', () => { close(); onRetry(); });
  });
  return {
    close,
    show(i) { cur = i === null ? null : Math.min(to, Math.max(from, i)); if (cur !== null) { pos.value = cur; pos.style.setProperty('--at', `${((100 * (cur - from)) / (to - from || 1)).toFixed(2)}%`); info(); } if (ground && vp) place(); },
    update(o) {
      const n = to, follow = cur === to;
      ({ track, pts, kinds, edges, to } = o);
      pos.max = to;
      if (!ground || !gl) return;
      const q = follow && vp ? project(at(to)) : null, W = canvas.clientWidth, H = canvas.clientHeight;
      if (follow && vp && (!q || q[0] < W * 0.12 || q[0] > W * 0.88 || q[1] < H * 0.2 || q[1] > H * 0.88)) { cam.x = pts[to].x; cam.y = pts[to].y; dirty = true; }   // keeps the skier in sight
      if (to !== n) setLine();
      extend();
    },
    playing(on) { if (live) return; $('.m3-play').classList.toggle('on', on); $('.m3-play').setAttribute('aria-label', on ? 'Zatrzymaj' : 'Odtwórz'); },
  };
}
