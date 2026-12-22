// 3D view of both boots + skis.
// Primary: WebGL 1 renderer of models/ski-set.glb (made from assets/zestaw_komplet.glb by
// tools/import-ski-model.mjs, ~210 KiB, ~7.7k triangles; left side only, the right one is
// drawn mirrored) - no libraries, one draw call per material per boot, and it only redraws
// when the orientation changed. Fallback (no WebGL / model failed to load):
// the original canvas-2D box model.
// Orientation shown = roll and pitch from the fusion filter. Yaw is NOT shown: a 6-axis
// IMU has no absolute heading reference, its yaw drifts.
import { quat, m3 } from '../algorithms/math3d.js';

const SIDE_COLORS = { left: [0.04, 0.38, 0.84], right: [0.82, 0.31, 0.0] };   // --left / --right in app.css
const INACTIVE = [0.70, 0.73, 0.77];
const GRID = [0.49, 0.61, 0.71];   // on --stage in app.css
const SNOW_Z = -4.0;        // cm, just under the ski base
const BOOT_OFFSET_Y = 15;   // cm between boot centre and the middle (stance width / 2)

function rollPitchQuat(q) {
  const e = quat.toEuler(q);
  const cr = Math.cos(e.roll / 2), sr = Math.sin(e.roll / 2), cp = Math.cos(e.pitch / 2), sp = Math.sin(e.pitch / 2);
  return { q: [cr * cp, sr * cp, cr * sp, -sr * sp], roll: e.roll, pitch: e.pitch };
}

export class BootView {
  constructor(canvas, modelUrl = 'models/ski-set.glb') {
    this.c = canvas;
    this.boots = {
      left: { q: quat.identity(), active: false },
      right: { q: quat.identity(), active: false },
    };
    this.dirty = true;
    this.impl = null;
    const gl = canvas.getContext('webgl', { antialias: true, alpha: true, powerPreference: 'low-power' });
    if (!gl) { this.impl = new Canvas2DView(canvas); return; }
    this.impl = new GLView(gl);
    this.impl.load(modelUrl).then(() => { this.dirty = true; }).catch((e) => {
      console.warn('3D model failed, using 2D fallback:', e);
      // a canvas that had a WebGL context cannot give a 2D one -> swap the element
      const c2 = canvas.cloneNode(false);
      canvas.replaceWith(c2);
      this.c = c2;
      this.impl = new Canvas2DView(c2);
      this.dirty = true;
    });
  }
  set(side, q) {
    const b = this.boots[side];
    if (!b) return;
    const r = rollPitchQuat(q);   // remove yaw (drifts)
    // skip redraws for sub-0.05 deg changes
    if (b.active && Math.abs(r.roll - (b.roll ?? 0)) < 1e-3 && Math.abs(r.pitch - (b.pitch ?? 0)) < 1e-3) return;
    Object.assign(b, r, { active: true });
    this.dirty = true;
  }
  /** No current data for this side: shown pale. */
  clear(side) {
    const b = this.boots[side];
    if (!b?.active) return;
    b.active = false;
    this.dirty = true;
  }
  draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(this.c.clientWidth * dpr), H = Math.round(this.c.clientHeight * dpr);
    if (!W || !H) return;   // hidden tab
    if (this.c.width !== W || this.c.height !== H) { this.c.width = W; this.c.height = H; this.dirty = true; }
    if (!this.dirty || !this.impl?.ready) return;
    this.dirty = false;
    this.impl.render(this.boots, W, H);
  }
}

// ------------------------------------------------------------------ GLB loading
async function loadGlb(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) throw new Error('not a glTF 2.0 binary');
  let off = 12, json = null, bin = null;
  while (off < buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off + 8, len)));
    else if (type === 0x004e4942) bin = new Uint8Array(buf, off + 8, len);
    off += 8 + len;
  }
  if (!json || !bin) throw new Error('GLB without JSON/BIN chunk');
  const TYPES = { 5126: Float32Array, 5123: Uint16Array, 5125: Uint32Array, 5121: Uint8Array, 5120: Int8Array };
  const SIZES = { SCALAR: 1, VEC3: 3 };
  const read = (i) => {
    const a = json.accessors[i], v = json.bufferViews[a.bufferView];
    const T = TYPES[a.componentType];
    const n = a.count * SIZES[a.type];
    const start = bin.byteOffset + (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
    if (!v.byteStride) return new T(bin.buffer.slice(start, start + n * T.BYTES_PER_ELEMENT));
    const out = new T(n), k = SIZES[a.type];                       // padded vertices
    const from = new T(bin.buffer.slice(start, start + a.count * v.byteStride));
    for (let e = 0; e < a.count; e++) for (let c = 0; c < k; c++) out[e * k + c] = from[(e * v.byteStride) / T.BYTES_PER_ELEMENT + c];
    return out;
  };
  const out = [];
  for (const mesh of json.meshes) {
    for (const p of mesh.primitives) {
      const mat = json.materials?.[p.material] ?? {};
      const g = read(p.attributes.POSITION), gn = read(p.attributes.NORMAL);
      // glTF (X left, Y up, Z forward, m) -> boot frame (x forward, y left, z up, cm)
      const pos = new Float32Array(g.length), nrm = new Float32Array(g.length);
      for (let i = 0; i < g.length; i += 3) {
        pos[i] = g[i + 2] * 100; pos[i + 1] = g[i] * 100; pos[i + 2] = g[i + 1] * 100;
        nrm[i] = gn[i + 2]; nrm[i + 1] = gn[i]; nrm[i + 2] = gn[i + 1];
      }
      let idx = read(p.indices);
      if (idx instanceof Uint8Array) idx = Uint16Array.from(idx);
      out.push({
        name: mat.name ?? '',
        // glTF colours are linear, the shader works in display (sRGB) values
        color: (mat.pbrMetallicRoughness?.baseColorFactor ?? [0.8, 0.8, 0.8, 1]).slice(0, 3)
          .map((c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)),
        metal: mat.pbrMetallicRoughness?.metallicFactor ?? 0,
        pos, nrm, idx,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ mat4 (column-major)
const mat4 = {
  mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
    return o;
  },
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  },
  lookAt(eye, target, up) {
    const z = norm([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
    const x = norm(crs(up, z)), y = crs(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0,
      -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
  },
  fromRotTrans(R, t, my = 1) {   // R: row-major 3x3 (math3d), t: vec3, my = -1: mirrored left <-> right
    return new Float32Array([R[0][0], R[1][0], R[2][0], 0, my * R[0][1], my * R[1][1], my * R[2][1], 0,
      R[0][2], R[1][2], R[2][2], 0, t[0], t[1], t[2], 1]);
  },
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ------------------------------------------------------------------ WebGL renderer
const VS = `
attribute vec3 aPos; attribute vec3 aNrm;
uniform mat4 uMVP; uniform mat4 uModel;
varying vec3 vN; varying vec3 vW;
void main() {
  vN = mat3(uModel) * aNrm;
  vW = (uModel * vec4(aPos, 1.0)).xyz;
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;
const FS = `
precision mediump float;
uniform vec3 uColor; uniform float uMetal; uniform vec3 uEye; uniform float uFlat;
varying vec3 vN; varying vec3 vW;
void main() {
  if (uFlat > 0.5) { gl_FragColor = vec4(uColor, 1.0); return; }
  vec3 n = normalize(vN);
  vec3 v = normalize(uEye - vW);
  if (dot(n, v) < 0.0) n = -n;                       // two-sided
  vec3 L = normalize(vec3(-0.35, 0.45, 0.85));         // key light (boot frame, z up)
  float d = max(dot(n, L), 0.0);
  float hemi = 0.5 + 0.5 * n.z;                        // sky / snow bounce
  vec3 h = normalize(L + v);
  float spec = pow(max(dot(n, h), 0.0), mix(24.0, 60.0, uMetal)) * mix(0.18, 0.6, uMetal);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.18;
  vec3 c = uColor * (0.24 + 0.52 * d + 0.18 * hemi + 0.26 * max(dot(n, v), 0.0)) + vec3(spec + rim);
  gl_FragColor = vec4(c, 1.0);
}`;

class GLView {
  constructor(gl) { this.gl = gl; this.ready = false; }

  async load(url) {
    const gl = this.gl;
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'), aNrm: gl.getAttribLocation(prog, 'aNrm'),
      uMVP: gl.getUniformLocation(prog, 'uMVP'), uModel: gl.getUniformLocation(prog, 'uModel'),
      uColor: gl.getUniformLocation(prog, 'uColor'), uMetal: gl.getUniformLocation(prog, 'uMetal'),
      uEye: gl.getUniformLocation(prog, 'uEye'), uFlat: gl.getUniformLocation(prog, 'uFlat'),
    };
    const prims = await loadGlb(url);
    this.prims = prims.map((p) => ({ ...p, ...this._upload(p.pos, p.nrm, p.idx) }));
    // snow grid under the skis (lines), z = bottom of the ski
    const lines = [];
    for (let x = -100; x <= 140; x += 20) lines.push(x, -60, SNOW_Z, x, 60, SNOW_Z);
    for (let y = -60; y <= 60; y += 20) lines.push(-100, y, SNOW_Z, 140, y, SNOW_Z);
    const lp = new Float32Array(lines);
    this.grid = { ...this._upload(lp, new Float32Array(lp.length).fill(0)), n: lp.length / 3 };
    this.ready = true;
  }

  _upload(pos, nrm, idx) {
    const gl = this.gl;
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    const nb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, nrm, gl.STATIC_DRAW);
    let ib = null, type = 0;
    if (idx) {
      ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
      type = idx instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
      if (type === gl.UNSIGNED_INT && !gl.getExtension('OES_element_index_uint')) throw new Error('32-bit indices unsupported');
    }
    return { vb, nb, ib, type, count: idx ? idx.length : 0 };
  }

  _bind(o) {
    const gl = this.gl, L = this.loc;
    gl.bindBuffer(gl.ARRAY_BUFFER, o.vb); gl.enableVertexAttribArray(L.aPos); gl.vertexAttribPointer(L.aPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, o.nb); gl.enableVertexAttribArray(L.aNrm); gl.vertexAttribPointer(L.aNrm, 3, gl.FLOAT, false, 0, 0);
    if (o.ib) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, o.ib);
  }

  render(boots, W, H) {
    const gl = this.gl, L = this.loc;
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(this.prog);
    // camera behind the skier, a little to the left and above, looking down the skis
    const eye = [-205, 77, 116], target = [6, 0, 7];
    const P = mat4.perspective(W / H < 1.2 ? 0.62 : 0.5, W / H, 10, 900);
    const VP = mat4.mul(P, mat4.lookAt(eye, target, [0, 0, 1]));
    gl.uniform3fv(L.uEye, eye);

    // grid
    gl.uniform1f(L.uFlat, 1);
    gl.uniform3fv(L.uColor, GRID);
    gl.uniformMatrix4fv(L.uMVP, false, VP);
    gl.uniformMatrix4fv(L.uModel, false, mat4.fromRotTrans(m3.identity(), [0, 0, 0]));
    this._bind(this.grid);
    gl.drawArrays(gl.LINES, 0, this.grid.n);

    gl.uniform1f(L.uFlat, 0);
    for (const [side, b] of Object.entries(boots)) {
      const M = mat4.fromRotTrans(quat.toMatrix(b.q), [0, side === 'left' ? BOOT_OFFSET_Y : -BOOT_OFFSET_Y, 0], side === 'left' ? 1 : -1);
      gl.uniformMatrix4fv(L.uModel, false, M);
      gl.uniformMatrix4fv(L.uMVP, false, mat4.mul(VP, M));
      const accent = b.active ? SIDE_COLORS[side] : INACTIVE;
      for (const p of this.prims) {
        let col = p.color;
        if (p.name === 'accent') col = accent;
        else if (!b.active) col = col.map((v) => 0.55 + v * 0.25);   // pale until data arrives
        gl.uniform3fv(L.uColor, col);
        gl.uniform1f(L.uMetal, p.metal);
        this._bind(p);
        gl.drawElements(gl.TRIANGLES, p.count, p.type, 0);
      }
    }
  }
}

// ------------------------------------------------------------------ canvas-2D fallback
function box(cx, cy, cz, sx, sy, sz, color) {
  const v = [];
  for (const dx of [-1, 1]) for (const dy of [-1, 1]) for (const dz of [-1, 1]) v.push([cx + dx * sx / 2, cy + dy * sy / 2, cz + dz * sz / 2]);
  const f = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
  return f.map((idx) => ({ pts: idx.map((i) => v[i]), color }));
}
function boxModel(accent) {
  return [
    ...box(0, 0, -1.5, 120, 9, 1.2, '#d9dde3'),
    ...box(52, 0, -1.2, 16, 8.4, 1.6, '#c4c9d0'),
    ...box(-2, 0, 0.8, 26, 9.5, 3.5, '#3a3f47'),
    ...box(-2, 0, 9, 22, 10, 13, accent),
    ...box(-6, 0, 20, 13, 9.4, 12, accent),
  ];
}
function shadeColor(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, ((n >> 16) & 255) * k), g = Math.min(255, ((n >> 8) & 255) * k), b = Math.min(255, (n & 255) * k);
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}

class Canvas2DView {
  constructor(canvas) {
    this.ctx = canvas.getContext('2d');
    this.ready = true;
    this.models = { left: boxModel('#0b62d6'), right: boxModel('#d14f00') };
  }
  render(boots, W, H) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    const yaw = 0.5, elev = 0.3;
    const camR = m3.mul(
      [[Math.cos(elev), 0, Math.sin(elev)], [0, 1, 0], [-Math.sin(elev), 0, Math.cos(elev)]],
      [[Math.cos(yaw), -Math.sin(yaw), 0], [Math.sin(yaw), Math.cos(yaw), 0], [0, 0, 1]],
    );
    const scale = Math.min(W / 95, H / 75);
    const light = [0.3, 0.5, 0.8];
    const faces = [];
    for (const [side, b] of Object.entries(boots)) {
      const R = quat.toMatrix(b.q);
      const off = side === 'left' ? [0, 16, 0] : [0, -16, 0];
      for (const f of this.models[side]) {
        const pv = f.pts.map((p) => {
          const r = m3.mulVec(R, p);
          const w = m3.mulVec(camR, [r[0] + off[0], r[1] + off[1], r[2] + off[2]]);
          return [-w[1], w[2], -w[0]];
        });
        const a = [pv[1][0] - pv[0][0], pv[1][1] - pv[0][1], pv[1][2] - pv[0][2]];
        const c = [pv[2][0] - pv[0][0], pv[2][1] - pv[0][1], pv[2][2] - pv[0][2]];
        const n = [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
        const nl = Math.hypot(...n) || 1;
        const depth = pv.reduce((s, p) => s + p[2], 0) / pv.length;
        const shade = 0.45 + 0.55 * Math.abs((n[0] * light[0] + n[1] * light[1] + n[2] * light[2]) / nl);
        faces.push({ pv, depth, shade, color: b.active ? f.color : '#c4c8ce' });
      }
    }
    faces.sort((p, q) => p.depth - q.depth);
    const cx = W / 2, cy = H * 0.55;
    for (const f of faces) {
      ctx.beginPath();
      f.pv.forEach((p, i) => {
        const persp = 420 / (420 - p[2]);
        const X = cx + p[0] * scale * persp, Y = cy - p[1] * scale * persp;
        if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
      });
      ctx.closePath();
      ctx.fillStyle = shadeColor(f.color, f.shade);
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.25)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
}
