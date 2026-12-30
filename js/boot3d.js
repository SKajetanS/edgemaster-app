// 3D view of both boots + skis on a groomed piste.
// Primary: WebGL 1 renderer of models/ski-set.glb (made from assets/v2_zestaw_komplet.glb by
// tools/import-ski-model.mjs; left side only, the right one is drawn mirrored) - no
// libraries, one draw call per material per boot, and it only redraws when the orientation
// changed. Sky, ridge and snow are computed in one shader, no pictures.
// A replay additionally moves the piste under the skis, turns them about the vertical and draws
// the route on the snow (setGround / setLine); the live picture uses none of this.
// On a snowboard both sensors sit on one board: it is drawn at the mean of their angles.
// Fallback (no WebGL / model failed to load): the original canvas-2D box model.
// Orientation shown = roll and pitch from the fusion filter. Yaw is NOT shown: a 6-axis
// IMU has no absolute heading reference, its yaw drifts.
import { quat, m3 } from '../algorithms/math3d.js';
import { boardPrims, EDGE_Y } from './board-model.js';

const SIDE_COLORS = { left: [0.005, 0.14, 0.72], right: [0.86, 0.13, 0.0] };   // linear; --left / --right in app.css
const SNOW_Z = -4.0;        // cm, just under the ski base
const BOOT_OFFSET_Y = 15;   // cm between boot centre and the middle (stance width / 2)

// Low behind the skier, a little to the left. The tilt and the lens follow from the picture:
// horizon just below the title (`top` px, includes the iPhone's island), ski tails above the lower edge.
const EYE = [-300, 41, 60];
const BELOW = 0.264;        // angle between the horizon and the lowest point of the skis, rad
// Replay with a route: higher and further back, so that the next turns are visible.
const EYE_ROUTE = [-350, 26, 150], BELOW_ROUTE = 0.545;
const LIVE_GROUND = { a: 0, x: 0, y: 0, still: 1 };
function camera(top, H, EYE, BELOW) {
  const h = 1 - (2 * (top + 28)) / H, b = 1 - 24 / H;
  let lo = 0.05, hi = 1.5;
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (Math.atan(h * m) + Math.atan(b * m) < BELOW) lo = m; else hi = m; }
  const down = Math.atan(h * lo);
  return { eye: EYE, target: [0, 0, EYE[2] + EYE[0] * Math.tan(down)], fov: 2 * Math.atan(lo) };
}

function rollPitchQuat(q) {
  const e = quat.toEuler(q);
  const cr = Math.cos(e.roll / 2), sr = Math.sin(e.roll / 2), cp = Math.cos(e.pitch / 2), sp = Math.sin(e.pitch / 2);
  return { q: [cr * cp, sr * cp, cr * sp, -sr * sp], roll: e.roll, pitch: e.pitch };
}

export class BootView {
  /** @param {() => number} titleBottom height covered by the title over the picture, CSS px */
  constructor(canvas, titleBottom = () => 0, modelUrl = 'models/ski-set.glb') {
    this.c = canvas;
    this.titleBottom = titleBottom;
    this.boots = {
      left: { q: quat.identity(), active: false },
      right: { q: quat.identity(), active: false },
    };
    this.dirty = true;
    this.impl = null;
    this.ground = LIVE_GROUND;
    this.line = null;
    this.rig = null;
    const gl = canvas.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'low-power' });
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
  /** null: skis; {goofy}: snowboard. */
  setRig(rig) {
    if (!rig === !this.rig && rig?.goofy === this.rig?.goofy) return;
    this.rig = rig;
    this.dirty = true;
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
  /** Replay: angles in rad; yaw = direction of the skis in the picture, + = left. */
  pose(side, roll, pitch, yaw = 0) {
    const b = this.boots[side], h = yaw / 2, z = Math.sin(h), w = Math.cos(h);
    const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2), cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
    const q = [cr * cp, sr * cp, cr * sp, -sr * sp];
    Object.assign(b, { q: [w * q[0] - z * q[3], w * q[1] - z * q[2], w * q[2] + z * q[1], w * q[3] + z * q[0]], roll, pitch, yaw, active: true });
    this.dirty = true;
  }
  /** Replay: a = direction of view relative to the grooming (rad), x/y = place on the piste (cm),
   *  still = 1 sharp, 0 blurred by speed. null: the fixed picture of the live view. */
  setGround(g) {
    if (!g !== (this.ground === LIVE_GROUND)) this.cam = null;
    this.ground = g ?? LIVE_GROUND;
    this.dirty = true;
  }
  /** Replay: coloured strips on the snow, [{pts: Float32Array x,y (triangle strip), rgba: Float32Array}]. */
  setLine(strips) { this.line = strips; this.dirty = true; }
  /** No current data for this side: shown pale. */
  clear(side) {
    const b = this.boots[side];
    if (!b?.active) return;
    b.active = false;
    this.dirty = true;
  }
  /** No sensors at all: the set is shown as a picture, level and in full colour. */
  showcase(on) {
    if (this.showcased === on) return;
    this.showcased = on;
    for (const side of ['left', 'right']) {
      const b = this.boots[side];
      if (on) Object.assign(b, { q: quat.identity(), active: false, roll: 0, pitch: 0 });
      b.fade = on ? 0 : 0.72;
    }
    this.dirty = true;
  }
  draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(this.c.clientWidth * dpr), H = Math.round(this.c.clientHeight * dpr);
    if (!W || !H) return;   // hidden tab
    if (this.c.width !== W || this.c.height !== H) { this.c.width = W; this.c.height = H; this.cam = null; this.dirty = true; }
    if (!this.dirty || !this.impl?.ready) return;
    const now = performance.now();
    if (now - (this.last ?? 0) < 30) return;   // 30 pictures per second are enough, saves the battery
    this.last = now;
    this.dirty = false;
    const route = this.ground !== LIVE_GROUND;
    this.cam ??= camera(this.titleBottom(), this.c.clientHeight, route ? EYE_ROUTE : EYE, route ? BELOW_ROUTE : BELOW);
    this.impl.render(this.boots, W, H, this.cam, this.ground, this.line, this.rig);
  }
}

/** One board from two feet: the mean of those that have data. */
function boardPose(boots) {
  const all = Object.values(boots), on = all.some((b) => b.active) ? all.filter((b) => b.active) : all, m = (k) => on.reduce((s, b) => s + (b[k] ?? 0), 0) / on.length;
  const cr = Math.cos(m('roll') / 2), sr = Math.sin(m('roll') / 2), cp = Math.cos(m('pitch') / 2), sp = Math.sin(m('pitch') / 2), h = (on[0].yaw ?? 0) / 2, z = Math.sin(h), w = Math.cos(h);
  const q = [cr * cp, sr * cp, cr * sp, -sr * sp];
  return { q: [w * q[0] - z * q[3], w * q[1] - z * q[2], w * q[2] + z * q[1], w * q[3] + z * q[0]], active: on[0].active, fade: on[0].fade };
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
    const from = new T(bin.buffer.slice(start, start + (a.count - 1) * v.byteStride + k * T.BYTES_PER_ELEMENT));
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
        nrm[i] = gn[i + 2]; nrm[i + 1] = gn[i]; nrm[i + 2] = gn[i + 1];   // scale does not matter, the shader normalises
      }
      let idx = read(p.indices);
      if (idx instanceof Uint8Array) idx = Uint16Array.from(idx);
      out.push({
        name: mat.name ?? '',
        color: (mat.pbrMetallicRoughness?.baseColorFactor ?? [0.8, 0.8, 0.8, 1]).slice(0, 3),   // linear
        metal: mat.pbrMetallicRoughness?.metallicFactor ?? 1,
        rough: mat.pbrMetallicRoughness?.roughnessFactor ?? 1,
        pos, nrm, idx,
        ao: p.attributes._AO === undefined ? new Float32Array(g.length / 3).fill(1) : Float32Array.from(read(p.attributes._AO), (x) => x / 127),
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ mat4 (column-major)
export const mat4 = {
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
// World: x forward, y left, z up, cm. Colours in the shaders are linear.
const SUN = norm([0.30, 0.62, 0.62]);
const SHADOW = { x: -130, y: -130, size: 260, px: 512 };   // ground area covered by the shadow texture

const COMMON = `
precision highp float;
const vec3 SKY_TOP = vec3(0.050, 0.200, 0.470);
const vec3 SKY_LOW = vec3(0.520, 0.720, 0.900);
const vec3 SNOW_LIT = vec3(0.600, 0.715, 0.840);
const vec3 SNOW_DARK = vec3(0.150, 0.270, 0.460);
vec3 display(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)); }
vec3 sky(float z) { return mix(SKY_LOW, SKY_TOP, pow(clamp(z * 3.4, 0.0, 1.0), 0.60)); }`;

const VS = `
attribute vec3 aPos; attribute vec3 aNrm; attribute float aAo;
uniform mat4 uVP; uniform mat4 uModel;
varying vec3 vN; varying vec3 vW; varying float vAo;
void main() {
  vec4 w = uModel * vec4(aPos, 1.0);
  vN = mat3(uModel) * aNrm; vW = w.xyz; vAo = aAo;
  gl_Position = uVP * w;
}`;
const FS = `${COMMON}
uniform vec3 uColor; uniform float uMetal; uniform float uRough; uniform vec3 uEye; uniform vec3 uSun; uniform float uFade;
varying vec3 vN; varying vec3 vW; varying float vAo;
void main() {
  vec3 n = normalize(vN), v = normalize(uEye - vW);
  float ao = vAo;
  if (dot(n, v) < 0.0) { n = -n; ao *= 0.6; }                  // sheets are seen from both sides
  vec3 h = normalize(uSun + v), r = reflect(-v, n);
  float nl = max(dot(n, uSun), 0.0) * smoothstep(0.05, 0.45, ao);
  float nv = max(dot(n, v), 0.0);
  vec3 f0 = mix(vec3(0.04), uColor, uMetal);
  vec3 f = f0 + (max(vec3(1.0 - uRough), f0) - f0) * pow(1.0 - nv, 5.0);
  vec3 ambient = mix(vec3(0.34, 0.42, 0.54), vec3(0.42, 0.56, 0.78), 0.5 + 0.5 * n.z) * ao;
  float a = max(uRough * uRough, 0.03), nh = max(dot(n, h), 0.0), d = nh * nh * (a * a - 1.0) + 1.0;
  float glint = min(a * a / (d * d) * 0.25, 5.0);
  vec3 env = mix(SNOW_LIT * 0.55, sky(max(r.z, 0.0)), smoothstep(-0.25 - uRough * 0.5, 0.15 + uRough * 0.5, r.z)) * ao;
  vec3 c = uColor * (1.0 - uMetal) * (vec3(0.92, 0.86, 0.76) * nl + ambient) + f * (env * (1.0 - 0.5 * uRough) + glint * nl);
  float grey = dot(c, vec3(0.3, 0.6, 0.1));
  c = mix(c, vec3(0.30, 0.40, 0.52) + 0.28 * grey, uFade);      // side without current data
  gl_FragColor = vec4(display(c), 1.0);
}`;

// Shadow of the skis and boots on the snow, drawn from above into a small texture.
const SHADOW_VS = `
attribute vec3 aPos; uniform mat4 uModel; uniform vec3 uSun; uniform vec4 uArea;
void main() {
  vec3 w = (uModel * vec4(aPos, 1.0)).xyz;
  vec2 p = w.xy - uSun.xy * (max(w.z - uArea.w, 0.0) / uSun.z);
  gl_Position = vec4((p - uArea.xy) / uArea.z * 2.0 - 1.0, 0.0, 1.0);
}`;
const SHADOW_FS = 'precision mediump float; void main() { gl_FragColor = vec4(1.0); }';

// Sky, ridge line and the groomed piste, one full-screen triangle.
const SCENE_VS = 'attribute vec3 aPos; varying vec2 vP; void main() { vP = aPos.xy; gl_Position = vec4(aPos.xy, 0.0, 1.0); }';
const SCENE_FS = `${COMMON}
varying vec2 vP;
uniform vec3 uEye; uniform vec3 uRight; uniform vec3 uUp; uniform vec3 uFwd; uniform vec4 uArea; uniform float uPix;
uniform sampler2D uShadow;
uniform vec4 uGround;                                            // cos, sin of the view; place on the piste, cm
uniform float uStill;
float hash(float x) { return fract(sin(x * 91.345) * 4758.54); }
// all patterns repeat after 51.2 m, so the place can be wrapped without a visible jump
float hash2(vec2 p) { p = mod(p, 128.0); return fract(sin(dot(p, vec2(12.99, 78.23))) * 4375.85); }
float cell(vec2 i) { return hash2(mod(i, 64.0)); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(cell(i), cell(i + vec2(1, 0)), f.x), mix(cell(i + vec2(0, 1)), cell(i + vec2(1, 1)), f.x), f.y); }
float peaks(float x) { float i = floor(x), f = fract(x); return mix(hash(i), hash(i + 1.0), f); }   // straight slopes
float ridge(float a, float s) { return 0.52 * peaks(a * 9.0 + s) + 0.28 * peaks(a * 23.0 + s * 3.0) + 0.13 * peaks(a * 61.0 + s) + 0.07 * peaks(a * 140.0 + s); }
float shade(vec2 p) { vec2 u = (p - uArea.xy) / uArea.z; return texture2D(uShadow, u).r; }
void main() {
  vec3 d = normalize(uFwd + vP.x * uRight + vP.y * uUp);
  vec3 c = sky(max(d.z, 0.0));
  if (d.z > -0.002) {
    float a = atan(d.y, d.x), e = uPix * 0.8;
    // snow-covered range: lit where the ridge falls towards the sun, haze at its foot
    float far = 0.012 + 0.165 * ridge(a, 5.0), fall = ridge(a + 0.012, 5.0) - ridge(a - 0.012, 5.0) + 0.9 * (ridge(a * 1.7 + d.z * 2.2, 8.0) - 0.5);
    vec3 rock = mix(vec3(0.150, 0.290, 0.500), vec3(0.700, 0.810, 0.920), smoothstep(-0.10, 0.10, fall));
    rock = mix(vec3(0.440, 0.630, 0.830), rock, smoothstep(0.0, 0.11, d.z) * 0.75);
    c = mix(rock, c, smoothstep(-e, e, d.z - far));
    float near = 0.010 + 0.022 * ridge(a * 1.6, 11.0) + 0.005 * peaks(a * 260.0);
    c = mix(mix(vec3(0.250, 0.420, 0.610), vec3(0.110, 0.225, 0.350), smoothstep(0.0, 0.03, d.z)), c, smoothstep(-e, e, d.z - near));
  } else {
    float t = (uArea.w - uEye.z) / d.z;
    vec2 p = uEye.xy + d.xy * t;
    float foot = t * uPix;                                       // size of a pixel across the piste, cm
    vec2 g = vec2(uGround.x * p.x - uGround.y * p.y, uGround.y * p.x + uGround.x * p.y) + uGround.zw;
    float w = 6.2831853 / 3.2, comb = uStill * sin(g.y * w) * clamp(1.25 - foot * 1.1, 0.0, 1.0);
    float lit = 0.80 + 0.11 * comb + 0.10 * (noise(g * vec2(0.0125, 0.05)) - 0.5) + 0.05 * uStill * (hash2(floor(g * 2.5)) - 0.5) * clamp(1.0 - foot, 0.0, 1.0);
    float s = 0.0, rad = 0.9 + 0.7 * foot;
    for (int i = 0; i < 12; i++) { float f = float(i), q = sqrt((f + 0.5) / 12.0) * rad * 1.6; s += shade(p + q * vec2(cos(f * 2.4), sin(f * 2.4))); }
    lit *= 1.0 - 0.80 * s / 12.0;
    c = mix(SNOW_DARK, SNOW_LIT, lit);
    c = mix(c, SKY_LOW, 1.0 - exp(-t * 0.00022));
  }
  gl_FragColor = vec4(display(c), 1.0);
}`;

// Route and tracks: flat strips just above the snow.
const LINE_VS = 'attribute vec3 aPos; attribute vec4 aNrm; uniform mat4 uVP; uniform float uZ; varying vec4 vC; void main() { vC = aNrm; gl_Position = uVP * vec4(aPos.xy, uZ, 1.0); }';
const LINE_FS = 'precision mediump float; varying vec4 vC; void main() { gl_FragColor = vC; }';

class GLView {
  constructor(gl) { this.gl = gl; this.ready = false; }

  _program(vs, fs) {
    const gl = this.gl, prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    }
    gl.bindAttribLocation(prog, 0, 'aPos'); gl.bindAttribLocation(prog, 1, 'aNrm'); gl.bindAttribLocation(prog, 2, 'aAo');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    const u = {};
    for (let i = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) { const { name } = gl.getActiveUniform(prog, i); u[name] = gl.getUniformLocation(prog, name); }
    return { prog, u };
  }

  async load(url) {
    const gl = this.gl;
    this.main = this._program(VS, FS);
    this.cast = this._program(SHADOW_VS, SHADOW_FS);
    this.scene = this._program(SCENE_VS, SCENE_FS);
    this.route = this._program(LINE_VS, LINE_FS);
    this.lineP = gl.createBuffer(); this.lineC = gl.createBuffer();
    this.quad = this._buffer(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]));
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SHADOW.px, SHADOW.px, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.prims = this._upload(await loadGlb(url));
    this.ready = true;
  }

  _upload(prims) {
    const gl = this.gl;
    return prims.map((p) => ({
      ...p, count: p.idx.length,
      vb: this._buffer(gl.ARRAY_BUFFER, p.pos), nb: this._buffer(gl.ARRAY_BUFFER, p.nrm), ab: this._buffer(gl.ARRAY_BUFFER, p.ao),
      ib: this._buffer(gl.ELEMENT_ARRAY_BUFFER, p.idx),
    }));
  }

  _buffer(target, data) {
    const gl = this.gl, b = gl.createBuffer();
    gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW);
    return b;
  }

  _attr(loc, buf, size) {
    const gl = this.gl;
    if (!buf) { gl.disableVertexAttribArray(loc); return; }
    gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  }

  _draw(p, shaded) {
    const gl = this.gl;
    this._attr(0, p.vb, 3); this._attr(1, shaded && p.nb, 3); this._attr(2, shaded && p.ab, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, p.ib);
    gl.drawElements(gl.TRIANGLES, p.count, gl.UNSIGNED_SHORT, 0);
  }

  render(boots, W, H, { eye, target, fov }, ground, line, rig = null) {
    const gl = this.gl, area = [SHADOW.x, SHADOW.y, SHADOW.size, SNOW_Z];
    if (rig) this.board ??= this._upload(boardPrims());
    const prims = rig ? this.board : this.prims, front = rig?.goofy ? 'right' : 'left', back = rig?.goofy ? 'left' : 'right';
    const models = rig ? [boardPose(boots)].map((b) => {
      const R = quat.toMatrix(b.q);
      return { side: null, b, M: mat4.fromRotTrans(R, [0, 0, EDGE_Y * Math.abs(R[2][1]) + SNOW_Z * (1 - R[2][2])], rig.goofy ? -1 : 1) };
    }) : Object.entries(boots).map(([side, b]) => {
      const left = side === 'left', R = quat.toMatrix(b.q);
      // a ski on edge stands on its edge: lift it by half its width
      const lift = 5.5 * Math.abs(R[2][1]);
      const o = left ? BOOT_OFFSET_Y : -BOOT_OFFSET_Y, yaw = b.yaw ?? 0;
      return { side, b, M: mat4.fromRotTrans(R, [-o * Math.sin(yaw), o * Math.cos(yaw), lift], left ? 1 : -1) };
    });

    // 1. shadow texture
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, SHADOW.px, SHADOW.px);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.cast.prog);
    gl.uniform3fv(this.cast.u.uSun, SUN); gl.uniform4fv(this.cast.u.uArea, area);
    for (const { M } of models) { gl.uniformMatrix4fv(this.cast.u.uModel, false, M); for (const p of prims) this._draw(p, false); }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // 2. sky and snow
    const fwd = norm([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]), right = norm(crs(fwd, [0, 0, 1])), up = crs(right, fwd);
    const ty = Math.tan(fov / 2), tx = (ty * W) / H;
    gl.viewport(0, 0, W, H);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.scene.prog);
    const s = this.scene.u;
    gl.uniform3fv(s.uEye, eye); gl.uniform3fv(s.uFwd, fwd);
    gl.uniform3fv(s.uRight, right.map((x) => x * tx)); gl.uniform3fv(s.uUp, up.map((x) => x * ty));
    gl.uniform4fv(s.uArea, area); gl.uniform1f(s.uPix, (2 * ty) / H); gl.uniform1i(s.uShadow, 0);
    gl.uniform4f(s.uGround, Math.cos(ground.a), Math.sin(ground.a), ground.x, ground.y); gl.uniform1f(s.uStill, ground.still);
    this._attr(0, this.quad, 3); this._attr(1, null); this._attr(2, null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const VP = mat4.mul(mat4.perspective(fov, W / H, 10, line ? 12000 : 900), mat4.lookAt(eye, target, [0, 0, 1]));
    if (line) {
      gl.useProgram(this.route.prog);
      gl.uniformMatrix4fv(this.route.u.uVP, false, VP); gl.uniform1f(this.route.u.uZ, SNOW_Z);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      for (const { pts, rgba } of line) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineP); gl.bufferData(gl.ARRAY_BUFFER, pts, gl.DYNAMIC_DRAW); this._attr(0, this.lineP, 2);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineC); gl.bufferData(gl.ARRAY_BUFFER, rgba, gl.DYNAMIC_DRAW); this._attr(1, this.lineC, 4);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, pts.length / 2);
      }
      gl.disable(gl.BLEND);
    }

    // 3. skis and boots
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(this.main.prog);
    const m = this.main.u;
    gl.uniformMatrix4fv(m.uVP, false, VP);
    gl.uniform3fv(m.uEye, eye); gl.uniform3fv(m.uSun, SUN);
    for (const { side, b, M } of models) {
      gl.uniformMatrix4fv(m.uModel, false, M);
      for (const p of prims) {
        const foot = p.part ? (p.part === 'F' ? front : back) : side, o = foot ? boots[foot] : b;     // a foot without data is pale, the board only without both
        gl.uniform1f(m.uFade, o.active ? 0 : o.fade ?? 0.72);
        gl.uniform3fv(m.uColor, p.name === 'accent' ? SIDE_COLORS[foot] : p.color);
        gl.uniform1f(m.uMetal, p.name === 'accent' ? 0 : p.metal);
        gl.uniform1f(m.uRough, p.name === 'accent' ? 0.6 : p.rough);
        this._draw(p, true);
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
    this.board = box(0, 0, -3.5, 156, 26, 1.2, '#d9dde3');
    this.foot = (x, color) => [...box(x, 1, 1, 11, 30, 6, '#3a3f47'), ...box(x, 6, 14, 11, 14, 22, color)];
  }
  render(boots, W, H, cam, ground, line, rig = null) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    const yaw = 0.5, elev = 0.3;
    const camR = m3.mul(
      [[Math.cos(elev), 0, Math.sin(elev)], [0, 1, 0], [-Math.sin(elev), 0, Math.cos(elev)]],
      [[Math.cos(yaw), -Math.sin(yaw), 0], [Math.sin(yaw), Math.cos(yaw), 0], [0, 0, 1]],
    );
    const scale = Math.min(W / 95, H / 75) * (rig ? 0.75 : 1);
    const light = [0.3, 0.5, 0.8];
    const faces = [];
    const parts = rig ? [{ b: boardPose(boots), off: [0, 0, 0], my: rig.goofy ? -1 : 1, faces: [...this.board, ...this.foot(26, rig.goofy ? '#d14f00' : '#0b62d6'), ...this.foot(-26, rig.goofy ? '#0b62d6' : '#d14f00')] }]
      : Object.entries(boots).map(([side, b]) => ({ b, off: [0, side === 'left' ? 16 : -16, 0], my: 1, faces: this.models[side] }));
    for (const { b, off, my, faces: list } of parts) {
      const R = quat.toMatrix(b.q);
      for (const f of list) {
        const pv = f.pts.map((p) => {
          const r = m3.mulVec(R, [p[0], my * p[1], p[2]]);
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
