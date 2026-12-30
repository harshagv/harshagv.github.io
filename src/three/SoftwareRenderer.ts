/**
 * SoftwareRenderer — a CPU stand-in for THREE.WebGLRenderer, used when the browser has no
 * WebGL (e.g. Chrome with "Use graphics acceleration when available" turned off).
 *
 * Why a renderer and not a separate 2D drawing: R3F accepts any object with `render(scene, camera)`
 * as `gl`. So the *same* <Scene/> runs in both modes — same useFrame logic, globe director poses,
 * spin, Sydney lock-on, PresentationControls drag, drei <Stars/>, texture loading — and only the
 * rasterisation differs. Nothing about the scene can drift between the two paths.
 *
 * It rasterises exactly the primitives Scene.tsx uses, porting each shader line for line, and
 * reproduces what the WebGL path does around them:
 *  - drawing-buffer size = CSS size × pixel ratio (R3F dpr [1, 2]), like WebGLRenderer.setSize;
 *  - 4× MSAA (R3F's default antialias: true) with the standard 4-sample pattern: coverage is per
 *    sample, shading per pixel, then resolved by averaging — also for point sprites;
 *  - RGBA8 framebuffer: fragment outputs clamped to [0, 1], 8-bit rounding on each blend;
 *  - three's blend modes: opaque = overwrite, AdditiveBlending = (SRC_ALPHA, ONE, ONE, ONE);
 *  - depth: the opaque black sphere hides stars and anything behind it;
 *  - ShaderMaterials get no tone mapping / colour-space conversion (their shaders have no chunks),
 *    built-in materials get ACES Filmic + sRGB OETF, as WebGLRenderer applies to them;
 *  - points are drawn once per vertex: IcosahedronGeometry is non-indexed, so most globe dots are
 *    drawn 6× on top of each other — reproduced as 6 saturating 8-bit blends;
 *  - single-sided meshes are back-face culled (the Sydney marker disappears behind the globe).
 *
 * The result is composited from a premultiplied buffer, like the WebGL canvas. Where an additive
 * glow is brighter than its own alpha (not representable in a 2D canvas) the alpha is raised to
 * the colour, which only dims the near-black page background behind that glow slightly.
 */
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  BackSide,
  CircleGeometry,
  Color,
  FrontSide,
  IcosahedronGeometry,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NormalBlending,
  Points,
  RingGeometry,
  SRGBColorSpace,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
} from 'three';
import type { BufferGeometry, Camera, Object3D, PerspectiveCamera, Scene, Texture } from 'three';

// Standard 4× MSAA sample positions, as offsets from the pixel's top-left. The standard pattern is
// defined in window coordinates, which WebGL measures from the bottom, so y is mirrored here.
const SX = [0.375, 0.875, 0.125, 0.625];
const SY = [0.875, 0.625, 0.375, 0.125];
const NS = 4;

const f32 = Math.fround;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
/** 8-bit value of one additive write (GPU blend → round to nearest). */
const q8 = (v: number) => Math.round(clamp01(v) * 255);

// ── three.js output chunks, ported (tonemapping_pars_fragment / colorspace_pars_fragment) ──────
function acesFilmic(r: number, g: number, b: number, exposure: number, out: number[]) {
  r *= exposure / 0.6; g *= exposure / 0.6; b *= exposure / 0.6;
  // ACESInputMat (column-major in GLSL → applied as rows here)
  const ir = 0.59719 * r + 0.35458 * g + 0.04823 * b;
  const ig = 0.076 * r + 0.90834 * g + 0.01566 * b;
  const ib = 0.0284 * r + 0.13383 * g + 0.83777 * b;
  const fit = (v: number) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
  const fr = fit(ir), fg = fit(ig), fb = fit(ib);
  out[0] = clamp01(1.60475 * fr - 0.53108 * fg - 0.07367 * fb);
  out[1] = clamp01(-0.10208 * fr + 1.10813 * fg - 0.00605 * fb);
  out[2] = clamp01(-0.00327 * fr - 0.07276 * fg + 1.07602 * fb);
}
const srgbOETF = (v: number) => (v <= 0.0031308 ? v * 12.92 : Math.pow(v, 0.41666) * 1.055 - 0.055);


// ── Digit glyphs from the dot-matrix fragment shader ────────────────────────────────────────────
function drawOne(x: number, y: number): number {
  const cx = x - 0.5, cy = y - 0.5;
  const bar = Math.abs(cx) <= 0.1 && Math.abs(cy) <= 0.4 ? 1 : 0;
  const serif = cx <= 0 && -cx <= 0.18 && cy <= 0.38 && cy >= 0.26 ? 1 : 0;
  return Math.min(bar + serif, 1);
}
function drawZero(x: number, y: number): number {
  const cx = x - 0.5, cy = y - 0.5;
  const ox = cx / 0.26, oy = cy / 0.4, ix = cx / 0.13, iy = cy / 0.26;
  return ox * ox + oy * oy <= 1 && ix * ix + iy * iy >= 1 ? 1 : 0;
}
/** hash21 evaluated in float32, as the GPU does. */
function hash21(px: number, py: number): number {
  const d = f32(f32(px * f32(127.1)) + f32(py * f32(311.7)));
  const s = f32(f32(Math.sin(d)) * f32(43758.5453));
  return s - Math.floor(s);
}

/** A Fresnel shell's uniforms, read once per frame. */
type ShellParams = {
  halo: boolean; power: number; intensity: number;
  cr: number; cg: number; cb: number; ar: number; ag: number; ab: number;
};

type DotCache = {
  key: string;
  n: number;
  px: Float32Array; py: Float32Array; pz: Float32Array; // local positions (= normals × radius)
  mult: Uint8Array;  // how many times WebGL draws this point
  isOne: Uint8Array; // digit "1" vs "0"
};

/** Sphere of a mesh in world space. */
function worldSphere(obj: Object3D, radius: number, outC: Vector3): number {
  outC.setFromMatrixPosition(obj.matrixWorld);
  const e = obj.matrixWorld.elements;
  const sx = Math.hypot(e[0], e[1], e[2]);
  const sy = Math.hypot(e[4], e[5], e[6]);
  const sz = Math.hypot(e[8], e[9], e[10]);
  return radius * Math.max(sx, sy, sz);
}


/** Convex hull of n points (xy interleaved), counter-clockwise, as an interleaved array. */
function convexHull(P: Float64Array, n: number): number[] {
  const ids = Array.from({ length: n }, (_, i) => i).sort((a, b) => P[2 * a] - P[2 * b] || P[2 * a + 1] - P[2 * b + 1]);
  const cross = (o: number, a: number, b: number) =>
    (P[2 * a] - P[2 * o]) * (P[2 * b + 1] - P[2 * o + 1]) - (P[2 * a + 1] - P[2 * o + 1]) * (P[2 * b] - P[2 * o]);
  const lower: number[] = [], upper: number[] = [];
  for (const i of ids) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop(); lower.push(i); }
  for (let t = ids.length - 1; t >= 0; t--) { const i = ids[t]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop(); upper.push(i); }
  const h = lower.slice(0, -1).concat(upper.slice(0, -1));
  const out: number[] = [];
  for (const i of h) out.push(P[2 * i], P[2 * i + 1]);
  return out;
}

/** Per sample row in [Y0, Y1], the x-interval covered by a convex polygon; empty → lo > hi. */
function hullSpans(h: number[], Y0: number, Y1: number, out: Float64Array) {
  for (let j = Y0 * NS * 2; j < (Y1 + 1) * NS * 2; j += 2) { out[j] = Infinity; out[j + 1] = -Infinity; }
  for (let i = 0; i < h.length; i += 2) {
    const e = (i + 2) % h.length;
    const up = h[i + 1] < h[e + 1];
    const xa = up ? h[i] : h[e], ya = up ? h[i + 1] : h[e + 1], xb = up ? h[e] : h[i], yb = up ? h[e + 1] : h[i + 1];
    if (ya === yb) continue;
    const m = (xb - xa) / (yb - ya);
    for (let row = Math.max(Y0, Math.floor(ya)); row <= Math.min(Y1, Math.floor(yb)); row++) {
      for (let k = 0; k < NS; k++) {
        const y = row + SY[k];
        if (y < ya || y >= yb) continue;
        const x = xa + (y - ya) * m, j = (row * NS + k) * 2;
        if (x < out[j]) out[j] = x;
        if (x > out[j + 1]) out[j + 1] = x;
      }
    }
  }
}

/** One back-facing shell triangle: screen corners and its attribute planes. */
type ShellTri = {
  y0: number; y1: number; ax: number; ay: number; bx: number; by: number; cx: number; cy: number;
  f: Float64Array; s: ShellParams;
};

/** x-interval where the horizontal line y crosses a screen triangle; empty → [1, 0]. */
function triRowSpan(t: ShellTri, y: number, out: Float64Array, j: number) {
  let lo = Infinity, hi = -Infinity, x: number;
  const a = t.ay <= y, b = t.by <= y, c = t.cy <= y;
  if (a !== b) { x = t.ax + ((y - t.ay) / (t.by - t.ay)) * (t.bx - t.ax); if (x < lo) lo = x; if (x > hi) hi = x; }
  if (b !== c) { x = t.bx + ((y - t.by) / (t.cy - t.by)) * (t.cx - t.bx); if (x < lo) lo = x; if (x > hi) hi = x; }
  if (c !== a) { x = t.cx + ((y - t.cy) / (t.ay - t.cy)) * (t.ax - t.cx); if (x < lo) lo = x; if (x > hi) hi = x; }
  if (lo > hi) { out[j] = 1; out[j + 1] = 0; } else { out[j] = lo; out[j + 1] = hi; }
}

/**
 * Shell fragment shader at screen point (x, y): perspective-correct varyings (extrapolated outside
 * the triangle, as GPUs do for edge pixels), then the GLSL ported. Writes clamped [r, g, b, a];
 * false if the fragment is discarded.
 */
function shadeShell(s: ShellParams, f: Float64Array, x: number, y: number, out: Float64Array): boolean {
  const iw = f[0] + x * f[1] + y * f[2];
  const sunDot = (f[21] + x * f[22] + y * f[23]) / iw;
  const dayMask = smoothstep(0, s.halo ? 0.28 : 0.3, sunDot);
  if (dayMask <= 0.001) return false; // night side: discard
  const nx = f[3] + x * f[4] + y * f[5], ny = f[6] + x * f[7] + y * f[8], nz = f[9] + x * f[10] + y * f[11];
  const px = f[12] + x * f[13] + y * f[14], py = f[15] + x * f[16] + y * f[17], pz = f[18] + x * f[19] + y * f[20];
  // dot(normalize(-vPosition), vNormal); vNormal is interpolated and not renormalised.
  const vd = (px * nx + py * ny + pz * nz) / (Math.sqrt(px * px + py * py + pz * pz) * iw);
  const base = 1 - Math.abs(vd);
  const fresnel = Math.pow(base, s.power);
  if (!s.halo) {
    out[0] = clamp01(s.cr); out[1] = clamp01(s.cg); out[2] = clamp01(s.cb);
    out[3] = clamp01(fresnel * s.intensity * dayMask);
    return true;
  }
  const midBoost = smoothstep(0.05, 0.55, sunDot) * (1 - smoothstep(0.55, 0.95, sunDot));
  const rim = fresnel * s.intensity * dayMask;
  const outer = Math.pow(fresnel, s.power * 0.65); // of the already-powered fresnel, as in the GLSL
  const k = rim * (0.85 + midBoost * 0.4), ka = outer * s.intensity * 0.45 * dayMask;
  out[0] = clamp01(s.cr * k + s.ar * ka);
  out[1] = clamp01(s.cg * k + s.ag * ka);
  out[2] = clamp01(s.cb * k + s.ab * ka);
  out[3] = clamp01(Math.max(rim, outer * 0.5));
  return true;
}

export class SoftwareRenderer {
  readonly isSoftwareRenderer = true;
  domElement: HTMLCanvasElement;
  // Properties R3F reads or writes on its renderer.
  outputColorSpace: string = SRGBColorSpace;
  toneMapping: number = ACESFilmicToneMapping;
  toneMappingExposure = 1;
  shadowMap = { enabled: false, type: 1, needsUpdate: false };
  autoClear = true;
  info = { render: { frame: 0, calls: 0, triangles: 0, points: 0, lines: 0 }, memory: { geometries: 0, textures: 0 } };

  private ctx: CanvasRenderingContext2D;
  private pixelRatio = 1;
  private cssW = 0;
  private cssH = 0;
  private W = 0;
  private H = 0;
  private acc: Uint8ClampedArray = new Uint8ClampedArray(0); // premultiplied RGBA8 (the "framebuffer")
  private acc32: Uint32Array = new Uint32Array(0);
  private image: ImageData | null = null;
  private out32: Uint32Array = new Uint32Array(0);
  // What was drawn, so only that is cleared and converted: one x-span per row for the globe
  // (body, shells, dots), plus small rects for stars and the marker.
  private rowLo = new Int32Array(0);
  private rowHi = new Int32Array(0);
  private prevLo = new Int32Array(0);
  private prevHi = new Int32Array(0);
  private dirty: number[] = [];     // rects drawn this frame: x0, y0, x1, y1 (exclusive)
  private prevDirty: number[] = [];
  private dotCache = new Map<string, DotCache>();
  private maskCache = new WeakMap<object, { w: number; h: number; r: Uint8ClampedArray }>();
  private warned = new Set<string>();

  // Per-frame camera
  private cam = new Vector3();
  private vp = new Matrix4();
  private view = new Matrix4();
  private proj = new Matrix4();
  private camR = new Float64Array(9); // camera right / up / forward (world)
  private p0 = 1; // projection [0][0]
  private p5 = 1; // projection [1][1]

  // Opaque black sphere of this frame (occluder): centre + radius, or r = 0 when none; plus the
  // exact per-sample x-spans of its faceted outline (2 numbers per sample row).
  private occ = { x: 0, y: 0, z: 0, r: 0 };
  private bodySpan = new Float64Array(0);
  private bodyY0 = 0;
  private bodyY1 = -1;
  private rowSamples = new Uint16Array(0);
  private rowFull = new Uint16Array(0);
  private rowMark = new Uint8Array(0);
  private rowTouched = new Int32Array(0);
  private triSpans = new Float64Array(NS * 2);
  private shadeOut = new Float64Array(4);

  constructor(canvas: HTMLCanvasElement) {
    this.domElement = canvas;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('SoftwareRenderer: 2D canvas unavailable');
    this.ctx = ctx;
  }

  // ── WebGLRenderer API surface used by R3F ────────────────────────────────────────────────────
  getPixelRatio() { return this.pixelRatio; }
  setPixelRatio(r: number) {
    if (r === undefined) return;
    this.pixelRatio = r;
    this.setSize(this.cssW, this.cssH, false);
  }
  getSize<T extends { set(x: number, y: number): T }>(target: T): T { return target.set(this.cssW, this.cssH); }
  setSize(width: number, height: number, updateStyle = true) {
    this.cssW = width;
    this.cssH = height;
    const W = Math.floor(width * this.pixelRatio);
    const H = Math.floor(height * this.pixelRatio);
    if (updateStyle !== false) {
      this.domElement.style.width = `${width}px`;
      this.domElement.style.height = `${height}px`;
    }
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.domElement.width = W;
    this.domElement.height = H;
    this.acc = new Uint8ClampedArray(Math.max(0, W * H * 4));
    this.acc32 = new Uint32Array(this.acc.buffer);
    this.image = W > 0 && H > 0 ? this.ctx.createImageData(W, H) : null;
    this.out32 = this.image ? new Uint32Array(this.image.data.buffer) : new Uint32Array(0);
    this.rowLo = new Int32Array(H).fill(W); this.rowHi = new Int32Array(H);
    this.bodySpan = new Float64Array(H * NS * 2);
    this.prevLo = new Int32Array(H).fill(W); this.prevHi = new Int32Array(H);
    this.dirty = [];
    this.prevDirty = [];
  }
  setClearColor() {}
  setClearAlpha() {}
  clear() {}
  compile() {}
  setAnimationLoop() {}
  forceContextLoss() {}
  dispose() {
    this.acc = new Uint8ClampedArray(0);
    this.image = null;
    this.dotCache.clear();
  }

  // ── Frame ────────────────────────────────────────────────────────────────────────────────────
  render(scene: Scene, camera: Camera) {
    if (!this.image || this.W === 0 || this.H === 0) return;
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    this.setupCamera(camera as PerspectiveCamera);

    // Clear what was drawn last frame (clear colour 0,0,0 with alpha 0, as R3F's alpha canvas).
    this.prevDirty = this.dirty;
    this.dirty = [];
    [this.prevLo, this.rowLo] = [this.rowLo, this.prevLo];
    [this.prevHi, this.rowHi] = [this.rowHi, this.prevHi];
    this.rowLo.fill(this.W); this.rowHi.fill(0);
    this.clearDirty();

    // Gather drawables, in the same buckets WebGLRenderer uses: opaque first, then transparent.
    const opaque: Mesh[] = [];
    const transparent: Object3D[] = [];
    scene.traverseVisible((o) => {
      const m = (o as Mesh).material;
      if (!m || Array.isArray(m) || !m.visible) return;
      if ((o as Mesh).isMesh || (o as Points).isPoints) (m.transparent ? transparent : opaque).push(o as Mesh);
    });

    this.occ.r = 0; this.bodyY0 = 0; this.bodyY1 = -1;
    for (const o of opaque) this.drawOpaque(o);

    // Shells first so the dot/star passes can add on top of their resolved edge pixels.
    const rest: Object3D[] = [];
    for (const o of transparent) {
      const mat = (o as Mesh).material as ShaderMaterial;
      if ((o as Mesh).isMesh && mat.isShaderMaterial && mat.side === BackSide && (o as Mesh).geometry instanceof SphereGeometry) continue;
      rest.push(o);
    }
    this.drawShells(transparent.filter((o) => !rest.includes(o)) as Mesh[]);
    for (const o of rest) this.drawTransparent(o);

    this.present();
    this.info.render.frame++;
  }

  private setupCamera(camera: PerspectiveCamera) {
    this.view.copy(camera.matrixWorldInverse);
    this.proj.copy(camera.projectionMatrix);
    this.vp.multiplyMatrices(this.proj, this.view);
    this.cam.setFromMatrixPosition(camera.matrixWorld);
    const e = camera.matrixWorld.elements;
    const rx = new Vector3(e[0], e[1], e[2]).normalize();
    const uy = new Vector3(e[4], e[5], e[6]).normalize();
    const bz = new Vector3(e[8], e[9], e[10]).normalize(); // camera looks down -Z
    this.camR.set([rx.x, rx.y, rx.z, uy.x, uy.y, uy.z, -bz.x, -bz.y, -bz.z]);
    this.p0 = this.proj.elements[0];
    this.p5 = this.proj.elements[5];
  }

  /** World-space ray direction (unnormalised, forward component = 1) through buffer point (x, y). */
  private rayDir(x: number, y: number, out: number[]) {
    const vx = (2 * x / this.W - 1) / this.p0;
    const vy = (1 - 2 * y / this.H) / this.p5;
    const R = this.camR;
    out[0] = R[0] * vx + R[3] * vy + R[6];
    out[1] = R[1] * vx + R[4] * vy + R[7];
    out[2] = R[2] * vx + R[5] * vy + R[8];
  }

  /** Projects a world point to buffer coords; returns view depth (> 0 in front) or -1 if clipped. */
  private project(x: number, y: number, z: number, out: number[]): number {
    const m = this.vp.elements;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0) return -1;
    const nz = cz / cw;
    if (nz < -1 || nz > 1) return -1;
    out[0] = (cx / cw + 1) * 0.5 * this.W;
    out[1] = (1 - cy / cw) * 0.5 * this.H;
    return cw;
  }

  // ── Opaque pass: the black globe body (MeshBasicMaterial, NoBlending) ───────────────────────
  /**
   * The body is a 64×64-segment SphereGeometry. Its outline on screen is the convex hull of its
   * projected vertices (a convex polyhedron projects to a convex polygon), so the faceted edge is
   * exactly the mesh's, ~1 px inside an ideal sphere. Per-sample x-spans of that polygon are kept in
   * `bodySpan` for the depth tests of later passes.
   */
  private drawOpaque(o: Mesh) {
    const geo = o.geometry;
    const mat = o.material as MeshBasicMaterial;
    if (!(geo instanceof SphereGeometry) || !(mat instanceof MeshBasicMaterial)) return this.warnOnce(o);
    const C = new Vector3();
    const r = worldSphere(o, geo.parameters.radius, C);
    this.occ = { x: C.x, y: C.y, z: C.z, r };

    // Project every vertex, take the convex hull (monotone chain).
    const pos = geo.attributes.position, M = o.matrixWorld.elements;
    const n = pos.count, P = new Float64Array(n * 2), p = [0, 0];
    let m = 0;
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const wx = M[0] * x + M[4] * y + M[8] * z + M[12], wy = M[1] * x + M[5] * y + M[9] * z + M[13], wz = M[2] * x + M[6] * y + M[10] * z + M[14];
      // Only vertices near the limb can be on the outline (facets span < 6°): skip the rest.
      const vx = this.cam.x - wx, vy = this.cam.y - wy, vz = this.cam.z - wz;
      const facing = (vx * (wx - C.x) + vy * (wy - C.y) + vz * (wz - C.z)) / (r * Math.hypot(vx, vy, vz));
      if (Math.abs(facing) > 0.25) continue;
      if (this.project(wx, wy, wz, p) < 0) return;
      P[m++] = p[0]; P[m++] = p[1];
    }
    const hull = convexHull(P, m / 2);
    if (hull.length < 6) return;
    let ymin = Infinity, ymax = -Infinity;
    for (let i = 1; i < hull.length; i += 2) { ymin = Math.min(ymin, hull[i]); ymax = Math.max(ymax, hull[i]); }
    const Y0 = Math.max(0, Math.floor(ymin)), Y1 = Math.min(this.H - 1, Math.ceil(ymax));
    this.bodyY0 = Y0; this.bodyY1 = Y1;

    const col = this.outputColor(mat.color.r, mat.color.g, mat.color.b);
    const cr = q8(col[0]), cg = q8(col[1]), cb = q8(col[2]), ca = q8(mat.opacity);
    const packed = ((ca << 24) | (cb << 16) | (cg << 8) | cr) >>> 0; // little-endian RGBA
    const acc = this.acc, acc32 = this.acc32, W = this.W, sp = this.bodySpan;
    hullSpans(hull, Y0, Y1, sp);
    for (let y = Y0; y <= Y1; y++) {
      let lo = Infinity, hi = -Infinity, inLo = -Infinity, inHi = Infinity;
      for (let k = 0; k < NS; k++) {
        const j = (y * NS + k) * 2;
        if (sp[j] > sp[j + 1]) { inLo = Infinity; continue; }
        lo = Math.min(lo, sp[j] - SX[k]); hi = Math.max(hi, sp[j + 1] - SX[k]);
        inLo = Math.max(inLo, sp[j] - SX[k]); inHi = Math.min(inHi, sp[j + 1] - SX[k]);
      }
      if (lo > hi) continue;
      const xa = Math.max(0, Math.floor(lo)), xb = Math.min(W - 1, Math.ceil(hi));
      // Fully covered pixels in one native fill; only the antialiased edge pixels are resolved.
      const fa = Math.max(xa, Math.ceil(inLo)), fb = Math.min(xb, Math.floor(inHi));
      if (fb >= fa) acc32.fill(packed, y * W + fa, y * W + fb + 1);
      for (let x = xa; x <= xb; x++) {
        if (x === fa && fb >= fa) { x = fb; continue; }
        const c = this.bodyCount(x, y);
        if (!c) continue;
        const i = (y * W + x) * 4;
        // Overwrite covered samples, keep the cleared (0) ones: resolve = average.
        acc[i] = Math.round(cr * c / NS); acc[i + 1] = Math.round(cg * c / NS);
        acc[i + 2] = Math.round(cb * c / NS); acc[i + 3] = Math.round(ca * c / NS);
      }
      this.markRow(y, xa, xb + 1);
    }
  }

  /** Is sample k of pixel (x, y) covered by the body? */
  private inBody(x: number, y: number, k: number): boolean {
    if (this.occ.r === 0 || y < this.bodyY0 || y > this.bodyY1) return false;
    const j = (y * NS + k) * 2, sx = x + SX[k];
    return sx >= this.bodySpan[j] && sx <= this.bodySpan[j + 1];
  }
  private bodyCount(x: number, y: number): number {
    let c = 0;
    for (let k = 0; k < NS; k++) if (this.inBody(x, y, k)) c++;
    return c;
  }

  private markRow(y: number, x0: number, x1: number) {
    if (x0 < this.rowLo[y]) this.rowLo[y] = Math.max(0, x0);
    if (x1 > this.rowHi[y]) this.rowHi[y] = Math.min(this.W, x1);
  }

  /**
   * Depth test of a sample at buffer point (x, y) of pixel (px, py) against the body: covered by
   * its outline and the body's front surface nearer than view depth `depth`.
   */
  private occluded(px: number, py: number, k: number, depth: number, d: number[]): boolean {
    if (!this.inBody(px, py, k)) return false;
    const o = this.occ;
    this.rayDir(px + SX[k], py + SY[k], d);
    const ox = this.cam.x - o.x, oy = this.cam.y - o.y, oz = this.cam.z - o.z;
    const a = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const b = ox * d[0] + oy * d[1] + oz * d[2];
    const c = ox * ox + oy * oy + oz * oz - o.r * o.r;
    const disc = b * b - a * c;
    // Inside the faceted outline but just outside the ideal sphere: treat as the edge (depth ≈ centre).
    const t = disc < 0 ? -b / a : (-b - Math.sqrt(disc)) / a; // forward component of d is 1 → view depth
    return t > 0 && t < depth;
  }

  // ── Atmosphere shells: BackSide Fresnel spheres (AtmosphereHalo + AtmosphereScatterLayer) ────
  /**
   * Rasterised as the actual SphereGeometry meshes, like WebGL: back faces only (side: BackSide),
   * perspective-correct varyings (vNormal is interpolated and not renormalised — the halo shader
   * uses it as is), depth-tested per sample against the body. Rows are processed one at a time
   * with a per-sample row buffer, so triangles sharing a pixel blend per sample, then resolve.
   */
  private drawShells(shells: Mesh[]) {
    const W = this.W, H = this.H;
    const tris: ShellTri[] = [];
    let yBot = -1;
    for (const o of shells) {
      const geo = o.geometry as SphereGeometry;
      const mat = o.material as ShaderMaterial;
      if (mat.blending !== AdditiveBlending || !geo.index) { this.warnOnce(o); continue; }
      const u = mat.uniforms;
      const halo = 'accentColor' in u;
      const col = u.color.value as Color, accent = (halo ? u.accentColor.value : u.color.value) as Color;
      const sun = u.sunDirection.value as Vector3;
      const sp: ShellParams = {
        halo, power: u.power.value as number, intensity: u.intensity.value as number,
        cr: col.r, cg: col.g, cb: col.b, ar: accent.r, ag: accent.g, ab: accent.b,
      };
      // Per vertex: screen x, y, then what the fragment shader needs, each divided by w so it is
      // linear across the screen: [1, vNormal.xyz, vPosition.xyz, dot(vWorldNormal, sun)] / w.
      const pos = geo.attributes.position.array, nor = geo.attributes.normal.array, M = o.matrixWorld.elements;
      const MV = new Matrix4().multiplyMatrices(this.view, o.matrixWorld).elements;
      const pr = this.proj.elements;
      const nv = pos.length / 3, VT = new Float64Array(nv * 10);
      for (let i = 0, j = 0, q = 0; i < nv; i++, j += 3, q += 10) {
        const x = pos[j], y = pos[j + 1], z = pos[j + 2], a = nor[j], b = nor[j + 1], c = nor[j + 2];
        const ex = MV[0] * x + MV[4] * y + MV[8] * z + MV[12];
        const ey = MV[1] * x + MV[5] * y + MV[9] * z + MV[13];
        const ez = MV[2] * x + MV[6] * y + MV[10] * z + MV[14];
        const iw = -1 / ez;
        VT[q] = ((pr[0] * ex + pr[8] * ez) * iw + 1) * 0.5 * W;
        VT[q + 1] = (1 - (pr[5] * ey + pr[9] * ez) * iw) * 0.5 * H;
        const vx = MV[0] * a + MV[4] * b + MV[8] * c, vy = MV[1] * a + MV[5] * b + MV[9] * c, vz = MV[2] * a + MV[6] * b + MV[10] * c;
        const l = iw / Math.sqrt(vx * vx + vy * vy + vz * vz);
        const wx = M[0] * a + M[4] * b + M[8] * c, wy = M[1] * a + M[5] * b + M[9] * c, wz = M[2] * a + M[6] * b + M[10] * c;
        VT[q + 2] = iw;
        VT[q + 3] = vx * l; VT[q + 4] = vy * l; VT[q + 5] = vz * l;
        VT[q + 6] = ex * iw; VT[q + 7] = ey * iw; VT[q + 8] = ez * iw;
        VT[q + 9] = ((wx * sun.x + wy * sun.y + wz * sun.z) / Math.sqrt(wx * wx + wy * wy + wz * wz)) * iw;
      }
      const idx = geo.index.array;
      for (let t = 0; t < idx.length; t += 3) {
        const A = idx[t] * 10, B = idx[t + 1] * 10, D = idx[t + 2] * 10;
        const ax = VT[A], ay = VT[A + 1], bx = VT[B], by = VT[B + 1], cx = VT[D], cy = VT[D + 1];
        // Signed area with y down: > 0 is clockwise on screen = a back face (three's front is CCW).
        const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
        if (area <= 0) continue;
        if (VT[A + 9] <= 0 && VT[B + 9] <= 0 && VT[D + 9] <= 0) continue; // night side: all discarded
        const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)));
        if (y1 < y0) continue;
        // Entirely behind the body? (its outline is convex: 3 corners well inside → all inside)
        if (this.deepInBody(ax, ay) && this.deepInBody(bx, by) && this.deepInBody(cx, cy)) continue;
        // Attribute planes f(x, y) = f0 + x·fx + y·fy.
        const f = new Float64Array(24);
        for (let k = 0; k < 8; k++) {
          const fa = VT[A + 2 + k], d1 = VT[B + 2 + k] - fa, d2 = VT[D + 2 + k] - fa;
          const fx = (d1 * (cy - ay) - d2 * (by - ay)) / area, fy = (d2 * (bx - ax) - d1 * (cx - ax)) / area;
          f[k * 3] = fa - fx * ax - fy * ay; f[k * 3 + 1] = fx; f[k * 3 + 2] = fy;
        }
        if (y1 > yBot) yBot = y1;
        tris.push({ y0, y1, ax, ay, bx, by, cx, cy, f, s: sp });
      }
    }
    if (!tris.length) return;
    tris.sort((p, q) => p.y0 - q.y0);

    if (this.rowSamples.length < W * NS * 4) { this.rowSamples = new Uint16Array(W * NS * 4); this.rowMark = new Uint8Array(W); this.rowTouched = new Int32Array(W); this.rowFull = new Uint16Array(W * 4); }
    const rowS = this.rowSamples, rowF = this.rowFull, mark = this.rowMark, touched = this.rowTouched;
    const out = this.shadeOut, acc = this.acc, span = this.triSpans, body = this.bodySpan;
    const active: ShellTri[] = [];
    let next = 0;
    for (let y = tris[0].y0; y <= yBot; y++) {
      while (next < tris.length && tris[next].y0 <= y) active.push(tris[next++]);
      // This row's body spans, and the pixels it covers completely (no shell sample can pass there).
      const hasBody = this.occ.r !== 0 && y >= this.bodyY0 && y <= this.bodyY1, bj = y * NS * 2;
      let inLo = hasBody ? -Infinity : Infinity, inHi = hasBody ? Infinity : -Infinity;
      if (hasBody) for (let k = 0; k < NS; k++) {
        inLo = Math.max(inLo, body[bj + 2 * k] - SX[k]); inHi = Math.min(inHi, body[bj + 2 * k + 1] - SX[k]);
      }
      const skipA = Math.ceil(inLo), skipB = Math.floor(inHi);
      // Pixels [edgeA, edgeB] touch the body with at least one sample.
      let edgeA = Infinity, edgeB = -Infinity;
      if (hasBody) for (let k = 0; k < NS; k++) if (body[bj + 2 * k] <= body[bj + 2 * k + 1]) {
        edgeA = Math.min(edgeA, body[bj + 2 * k] - SX[k]); edgeB = Math.max(edgeB, body[bj + 2 * k + 1] - SX[k]);
      }
      let nt = 0, xlo = W, xhi = -1, keep = 0;
      for (let ti = 0; ti < active.length; ti++) {
        const T = active[ti];
        if (T.y1 < y) continue;
        active[keep++] = T;
        let pxa = W, pxb = -1;
        for (let k = 0; k < NS; k++) {
          triRowSpan(T, y + SY[k], span, k * 2);
          if (span[k * 2] <= span[k * 2 + 1]) {
            pxa = Math.min(pxa, Math.floor(span[k * 2] - SX[k])); pxb = Math.max(pxb, Math.ceil(span[k * 2 + 1] - SX[k]));
          }
        }
        if (pxa < 0) pxa = 0; if (pxb > W - 1) pxb = W - 1;
        // Pixels with all 4 samples in the triangle (and clear of the body) take the fast path.
        let fullA = -Infinity, fullB = Infinity;
        for (let k = 0; k < NS; k++) { fullA = Math.max(fullA, span[k * 2] - SX[k]); fullB = Math.min(fullB, span[k * 2 + 1] - SX[k]); }
        for (let x = pxa; x <= pxb; x++) {
          if (x >= skipA && x <= skipB) { x = skipB; continue; }
          if (x >= fullA && x < fullB && (x < edgeA || x > edgeB)) {
            if (!shadeShell(T.s, T.f, x + 0.5, y + 0.5, out)) continue;
            const j = x * 4, al = out[3] * 255;
            rowF[j] += (out[0] * al + 0.5) | 0; rowF[j + 1] += (out[1] * al + 0.5) | 0;
            rowF[j + 2] += (out[2] * al + 0.5) | 0; rowF[j + 3] += (al + 0.5) | 0;
            if (!mark[x]) { mark[x] = 1; touched[nt++] = x; if (x < xlo) xlo = x; if (x > xhi) xhi = x; }
            continue;
          }
          let cov = 0;
          for (let k = 0; k < NS; k++) {
            const sx = x + SX[k];
            if (sx < span[k * 2] || sx >= span[k * 2 + 1]) continue;
            if (hasBody && sx >= body[bj + 2 * k] && sx <= body[bj + 2 * k + 1]) continue; // depth test
            cov |= 1 << k;
          }
          if (!cov || !shadeShell(T.s, T.f, x + 0.5, y + 0.5, out)) continue;
          const r = q8(out[0] * out[3]), g = q8(out[1] * out[3]), b = q8(out[2] * out[3]), a = q8(out[3]);
          for (let k = 0; k < NS; k++) {
            if (!(cov & (1 << k))) continue;
            const j = (x * NS + k) * 4;
            rowS[j] = Math.min(255, rowS[j] + r); rowS[j + 1] = Math.min(255, rowS[j + 1] + g);
            rowS[j + 2] = Math.min(255, rowS[j + 2] + b); rowS[j + 3] = Math.min(255, rowS[j + 3] + a);
          }
          if (!mark[x]) { mark[x] = 1; touched[nt++] = x; if (x < xlo) xlo = x; if (x > xhi) xhi = x; }
          mark[x] = 2; // has per-sample data
        }
      }
      active.length = keep;
      // Resolve: body samples are opaque black, the rest carry the shell blends.
      for (let t = 0; t < nt; t++) {
        const x = touched[t], simple = mark[x] === 1, i = (y * W + x) * 4, u = x * 4;
        mark[x] = 0;
        const fr = rowF[u], fg = rowF[u + 1], fb = rowF[u + 2], fa = rowF[u + 3]; // same on all samples
        rowF[u] = rowF[u + 1] = rowF[u + 2] = rowF[u + 3] = 0;
        if (simple) { acc[i] = fr; acc[i + 1] = fg; acc[i + 2] = fb; acc[i + 3] = fa; continue; } // clamped array
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < NS; k++) {
          const j = (x * NS + k) * 4;
          if (hasBody && this.inBody(x, y, k)) a += 255;
          else {
            r += Math.min(255, rowS[j] + fr); g += Math.min(255, rowS[j + 1] + fg);
            b += Math.min(255, rowS[j + 2] + fb); a += Math.min(255, rowS[j + 3] + fa);
          }
          rowS[j] = rowS[j + 1] = rowS[j + 2] = rowS[j + 3] = 0;
        }
        acc[i] = Math.round(r / NS); acc[i + 1] = Math.round(g / NS); acc[i + 2] = Math.round(b / NS); acc[i + 3] = Math.round(a / NS);
      }
      if (nt) this.markRow(y, xlo, xhi + 1);
    }
  }

  /** A vertex is 2 px or more inside the body outline on all its sample rows. */
  private deepInBody(x: number, y: number): boolean {
    if (this.occ.r === 0) return false;
    const row = Math.floor(y);
    if (row - 2 < this.bodyY0 || row + 2 > this.bodyY1) return false;
    for (const r of [row - 2, row + 2]) {
      const j = (r * NS) * 2, j2 = (r * NS + NS - 1) * 2;
      if (!(x - 2 >= this.bodySpan[j] && x + 2 <= this.bodySpan[j + 1] && x - 2 >= this.bodySpan[j2] && x + 2 <= this.bodySpan[j2 + 1])) return false;
    }
    return true;
  }

  // ── Transparent pass ─────────────────────────────────────────────────────────────────────────
  private drawTransparent(o: Object3D) {
    const mat = (o as Mesh).material as ShaderMaterial | MeshBasicMaterial;
    if ((o as Points).isPoints && (mat as ShaderMaterial).isShaderMaterial) {
      const u = (mat as ShaderMaterial).uniforms;
      if (u.maskTexture && (o as Points).geometry instanceof IcosahedronGeometry) return this.drawDots(o as Points, mat as ShaderMaterial);
      if (u.time && u.fade) return this.drawStars(o as Points, mat as ShaderMaterial);
    }
    if ((o as Mesh).isMesh && mat instanceof MeshBasicMaterial && mat.blending === AdditiveBlending) {
      const g = (o as Mesh).geometry;
      if (g instanceof CircleGeometry) return this.drawFlat(o as Mesh, mat, 0, g.parameters.radius);
      if (g instanceof RingGeometry) return this.drawFlat(o as Mesh, mat, g.parameters.innerRadius, g.parameters.outerRadius);
    }
    if (mat.blending !== NormalBlending || mat.transparent) this.warnOnce(o);
  }

  /** Additive write of `n`/4 of a pixel's samples with an 8-bit value per sample (already saturated). */
  private addPixel(i: number, n: number, r: number, g: number, b: number, a: number) {
    const acc = this.acc, f = n / NS;
    acc[i] = Math.min(255, acc[i] + Math.round(r * f));
    acc[i + 1] = Math.min(255, acc[i + 1] + Math.round(g * f));
    acc[i + 2] = Math.min(255, acc[i + 2] + Math.round(b * f));
    acc[i + 3] = Math.min(255, acc[i + 3] + Math.round(a * f));
  }

  private getDots(geo: BufferGeometry, tex: Texture): DotCache | null {
    const img = tex.image as (CanvasImageSource & { width: number; height: number }) | undefined;
    if (!img || !img.width) return null;
    const key = `${geo.uuid}:${tex.uuid}`;
    const hit = this.dotCache.get(key);
    if (hit) return hit;
    // Land mask, bilinear like texture2D at mip 0 (a point's UV has zero derivatives).
    let mask = this.maskCache.get(img as object);
    if (!mask) {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const cx = c.getContext('2d', { willReadFrequently: true });
      if (!cx) return null;
      cx.drawImage(img, 0, 0);
      const data = cx.getImageData(0, 0, c.width, c.height).data;
      const r = new Uint8ClampedArray(c.width * c.height);
      for (let i = 0; i < r.length; i++) r[i] = data[i * 4];
      mask = { w: c.width, h: c.height, r };
      this.maskCache.set(img as object, mask);
    }
    const sample = (u: number, v: number) => {
      // flipY: v = 1 is the image's top row. Texel centres at (i + 0.5) / size, clamp-to-edge.
      const fx = u * mask!.w - 0.5, fy = (1 - v) * mask!.h - 0.5;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
      const at = (x: number, y: number) => mask!.r[Math.min(mask!.h - 1, Math.max(0, y)) * mask!.w + Math.min(mask!.w - 1, Math.max(0, x))];
      return ((at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty) / 255;
    };
    // WebGL draws every vertex of the non-indexed geometry, and copies of a point can differ in the
    // last float bit — enough to land either side of the coast or of a digit cell. So decide land
    // and digit per vertex, then merge the copies that agree, with a count.
    const pos = geo.attributes.position;
    const idx = new Map<string, number>();
    const xs: number[] = [], ys: number[] = [], zs: number[] = [], ms: number[] = [], ones: number[] = [];
    const TAU32 = f32(2 * 3.141592653589793), PI32 = f32(3.141592653589793);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const l = Math.hypot(x, y, z);
      const u = f32(0.5 + f32(f32(Math.atan2(f32(x / l), f32(z / l))) / TAU32));
      const v = f32(0.5 + f32(f32(Math.asin(f32(y / l))) / PI32));
      if (sample(u, v) > 0.5) continue; // water → discard
      const one = hash21(Math.floor(f32(u * 128)), Math.floor(f32(v * 64))) >= 0.5 ? 1 : 0;
      const k = `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)},${one}`;
      const j = idx.get(k);
      if (j !== undefined) { ms[j]++; continue; }
      idx.set(k, xs.length); xs.push(x); ys.push(y); zs.push(z); ms.push(1); ones.push(one);
    }
    const out: DotCache = {
      key, n: xs.length,
      px: new Float32Array(xs), py: new Float32Array(ys), pz: new Float32Array(zs),
      mult: new Uint8Array(ms), isOne: new Uint8Array(ones),
    };
    this.dotCache.set(key, out);
    return out;
  }

  // ── DotMatrix points (the binary 0/1 globe) ─────────────────────────────────────────────────
  private drawDots(o: Points, mat: ShaderMaterial) {
    const u = mat.uniforms;
    const dots = this.getDots(o.geometry, u.maskTexture.value as Texture);
    if (!dots) return;
    const size = u.uPointSize.value as number, boost = u.uGlyphBoost.value as number;
    const cF = u.colorFront.value as Color, cB = u.colorBack.value as Color;
    const sun = u.sunDirection.value as Vector3;
    const M = o.matrixWorld.elements;
    const half = size / 2, inv = 1 / size;
    const W = this.W, H = this.H, cam = this.cam;
    const p = [0, 0], d = [0, 0, 0];
    const pxPerUnit = this.p5 * H * 0.5; // at view depth 1
    const lift = Math.hypot(dots.px[0], dots.py[0], dots.pz[0]) * Math.hypot(M[0], M[1], M[2]) - this.occ.r;
    let bx0 = W, by0 = H, bx1 = 0, by1 = 0;
    // Box-filter sub-sample offsets, in sprite units (one screen pixel = 1 / uPointSize).
    const OFF = [-0.375, -0.125, 0.125, 0.375].map((v) => v * inv);
    for (let j = 0; j < dots.n; j++) {
      const lx = dots.px[j], ly = dots.py[j], lz = dots.pz[j];
      const wx = M[0] * lx + M[4] * ly + M[8] * lz + M[12];
      const wy = M[1] * lx + M[5] * ly + M[9] * lz + M[13];
      const wz = M[2] * lx + M[6] * ly + M[10] * lz + M[14];
      // world normal = normalize(modelMatrix · normal); normal attr = normalised position
      let nx = M[0] * lx + M[4] * ly + M[8] * lz, ny = M[1] * lx + M[5] * ly + M[9] * lz, nz = M[2] * lx + M[6] * ly + M[10] * lz;
      const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
      let vx = cam.x - wx, vy = cam.y - wy, vz = cam.z - wz;
      const vl = Math.hypot(vx, vy, vz); vx /= vl; vy /= vl; vz /= vl;
      const facing = vx * nx + vy * ny + vz * nz;
      if (facing < 0) continue;
      const depth = this.project(wx, wy, wz, p);
      if (depth < 0) continue;
      const sunLit = smoothstep(0.05, 0.55, Math.max(0, nx * sun.x + ny * sun.y + nz * sun.z));
      const rim = Math.pow(1 - Math.abs(facing), 3.5) * sunLit;
      const mf = smoothstep(0, 0.55, facing);
      const k = 0.5 + sunLit * 1.15;
      const lr = clamp01((cB.r + (cF.r - cB.r) * mf) * k + 1.0 * rim * 0.75 + cF.r * sunLit * 0.18);
      const lg = clamp01((cB.g + (cF.g - cB.g) * mf) * k + 0.85 * rim * 0.75 + cF.g * sunLit * 0.18);
      const lb = clamp01((cB.b + (cF.b - cB.b) * mf) * k + 0.55 * rim * 0.75 + cF.b * sunLit * 0.18);
      const alpha0 = (0.1 + (0.78 - 0.1) * mf) * (0.45 + sunLit * 0.45) * smoothstep(0, 0.12, facing);
      const one = dots.isOne[j] === 1, mult = dots.mult[j];
      const sx0 = p[0] - half, sy0 = p[1] - half; // sprite's top-left in buffer px
      const X0 = Math.floor(sx0), Y0 = Math.floor(sy0);
      // A dot floats above the body; its sprite can only dip behind it near the limb.
      const nearLimb = facing < 0.35 || (size * depth) / pxPerUnit > lift;
      for (let py = Y0; py <= Y0 + size; py++) {
        if (py < 0 || py >= H) continue;
        for (let px = X0; px <= X0 + size; px++) {
          if (px < 0 || px >= W) continue;
          // MSAA coverage of the point square, minus samples hidden behind the body.
          let n = 0;
          for (let s = 0; s < NS; s++) {
            const sx = px + SX[s], sy = py + SY[s];
            if (sx >= sx0 && sx < sx0 + size && sy >= sy0 && sy < sy0 + size && !(nearLimb && this.occluded(px, py, s, depth, d))) n++;
          }
          if (!n) continue;
          // gl_PointCoord at the pixel centre (y down), flipped upright as the shader does.
          const pcx = (px + 0.5 - sx0) * inv, pcy = 1 - (py + 0.5 - sy0) * inv;
          let cov = 0;
          for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) {
            cov += one ? drawOne(pcx + OFF[a], pcy + OFF[b]) : drawZero(pcx + OFF[a], pcy + OFF[b]);
          }
          cov = Math.min((cov / 16) * boost, 1);
          if (cov < 0.01) continue;
          const al = clamp01(alpha0 * cov);
          // `mult` identical draws, each an 8-bit saturating add on the same samples.
          const qr = Math.min(255, mult * q8(lr * al)), qg = Math.min(255, mult * q8(lg * al));
          const qb = Math.min(255, mult * q8(lb * al)), qa = Math.min(255, mult * q8(al));
          this.addPixel((py * W + px) * 4, n, qr, qg, qb, qa);
        }
      }
      if (X0 < bx0) bx0 = X0; if (Y0 < by0) by0 = Y0;
      if (X0 + size + 1 > bx1) bx1 = X0 + size + 1; if (Y0 + size + 1 > by1) by1 = Y0 + size + 1;
    }
    if (bx1 > bx0) for (let y = Math.max(0, by0); y < Math.min(H, by1); y++) this.markRow(y, bx0, bx1);
  }

  // ── drei <Stars/>: StarfieldMaterial (tone-mapped, sRGB, soft round sprites) ───────────────
  private drawStars(o: Points, mat: ShaderMaterial) {
    const geo = o.geometry;
    const pos = geo.attributes.position, col = geo.attributes.color, sz = geo.attributes.size;
    if (!pos || !col || !sz) return;
    const time = mat.uniforms.time.value as number;
    const fade = mat.uniforms.fade.value ? 1 : 0;
    const mv = new Matrix4().multiplyMatrices(this.view, o.matrixWorld).elements;
    const P = this.proj.elements;
    const W = this.W, H = this.H;
    const pulse = 3 + Math.sin(time + 100);
    const d = [0, 0, 0];
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      // vec4(position, 0.5): the translation counts half.
      const mx = mv[0] * x + mv[4] * y + mv[8] * z + 0.5 * mv[12];
      const my = mv[1] * x + mv[5] * y + mv[9] * z + 0.5 * mv[13];
      const mz = mv[2] * x + mv[6] * y + mv[10] * z + 0.5 * mv[14];
      const cw = -mz;
      if (cw <= 0) continue;
      const ndx = (P[0] * mx + P[8] * mz) / cw, ndy = (P[5] * my + P[9] * mz) / cw;
      const ndz = (P[10] * mz + P[14] * 0.5) / cw;
      if (ndx < -1 || ndx > 1 || ndy < -1 || ndy > 1 || ndz < -1 || ndz > 1) continue;
      const s = Math.max(1, sz.getX(i) * (30 / -mz) * pulse);
      const cx = (ndx + 1) * 0.5 * W, cy = (1 - ndy) * 0.5 * H;
      const sx0 = cx - s / 2, sy0 = cy - s / 2;
      const [cr, cg, cb] = this.outputColor(col.getX(i), col.getY(i), col.getZ(i));
      const X0 = Math.floor(sx0), Y0 = Math.floor(sy0), X1 = Math.floor(sx0 + s), Y1 = Math.floor(sy0 + s);
      for (let py = Math.max(0, Y0); py <= Math.min(H - 1, Y1); py++) {
        for (let px = Math.max(0, X0); px <= Math.min(W - 1, X1); px++) {
          let n = 0;
          for (let k = 0; k < NS; k++) {
            const qx = px + SX[k], qy = py + SY[k];
            if (qx >= sx0 && qx < sx0 + s && qy >= sy0 && qy < sy0 + s && !this.occluded(px, py, k, cw, d)) n++;
          }
          if (!n) continue;
          let op = 1;
          if (fade === 1) {
            const dx = (px + 0.5 - sx0) / s - 0.5, dy = (py + 0.5 - sy0) / s - 0.5;
            op = 1 / (1 + Math.exp(16 * (Math.hypot(dx, dy) - 0.25)));
          }
          this.addPixel((py * W + px) * 4, n, q8(cr * op), q8(cg * op), q8(cb * op), q8(op));
        }
      }
      this.dirty.push(Math.max(0, X0), Math.max(0, Y0), Math.min(W, X1 + 1), Math.min(H, Y1 + 1));
    }
  }

  // ── Sydney marker: flat CircleGeometry / RingGeometry, MeshBasicMaterial additive, no depth ──
  private drawFlat(o: Mesh, mat: MeshBasicMaterial, r0: number, r1: number) {
    const e = o.matrixWorld.elements;
    const C = new Vector3(e[12], e[13], e[14]);
    const X = new Vector3(e[0], e[1], e[2]), Y = new Vector3(e[4], e[5], e[6]);
    const N = new Vector3().crossVectors(X, Y).normalize();
    // FrontSide: the face (normal +Z) must face the camera.
    const toCam = new Vector3().subVectors(this.cam, C);
    if (mat.side === FrontSide && toCam.dot(N) <= 0) return;
    const xx = X.lengthSq(), yy = Y.lengthSq();
    const col = this.outputColor(mat.color.r, mat.color.g, mat.color.b);
    const al = clamp01(mat.opacity);
    if (al <= 0) return;
    const qr = q8(col[0] * al), qg = q8(col[1] * al), qb = q8(col[2] * al), qa = q8(al);
    // Screen box from the quad's corners.
    const p = [0, 0];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [a, b] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const wx = C.x + (X.x * a + Y.x * b) * r1, wy = C.y + (X.y * a + Y.y * b) * r1, wz = C.z + (X.z * a + Y.z * b) * r1;
      if (this.project(wx, wy, wz, p) < 0) return;
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
    }
    const X0 = Math.max(0, Math.floor(x0) - 1), Y0 = Math.max(0, Math.floor(y0) - 1);
    const X1 = Math.min(this.W - 1, Math.ceil(x1) + 1), Y1 = Math.min(this.H - 1, Math.ceil(y1) + 1);
    const d = [0, 0, 0];
    const denomN = N;
    for (let py = Y0; py <= Y1; py++) {
      for (let px = X0; px <= X1; px++) {
        let n = 0;
        for (let k = 0; k < NS; k++) {
          this.rayDir(px + SX[k], py + SY[k], d);
          const dn = d[0] * denomN.x + d[1] * denomN.y + d[2] * denomN.z;
          if (Math.abs(dn) < 1e-12) continue;
          const t = -(toCam.x * denomN.x + toCam.y * denomN.y + toCam.z * denomN.z) / dn;
          if (t <= 0) continue;
          const hx = toCam.x + t * d[0], hy = toCam.y + t * d[1], hz = toCam.z + t * d[2]; // hit − C
          const u = (hx * X.x + hy * X.y + hz * X.z) / xx, v = (hx * Y.x + hy * Y.y + hz * Y.z) / yy;
          const rr = u * u + v * v;
          if (rr <= r1 * r1 && rr >= r0 * r0) n++;
        }
        if (n) this.addPixel((py * this.W + px) * 4, n, qr, qg, qb, qa);
      }
    }
    this.dirty.push(X0, Y0, X1 + 1, Y1 + 1);
  }

  // ── Output ───────────────────────────────────────────────────────────────────────────────────
  private clearDirty() {
    const acc32 = this.acc32, W = this.W, lo = this.prevLo, hi = this.prevHi;
    for (let y = 0; y < this.H; y++) if (hi[y] > lo[y]) acc32.fill(0, y * W + lo[y], y * W + hi[y]);
    const r = this.prevDirty;
    for (let i = 0; i < r.length; i += 4) {
      for (let y = r[i + 1]; y < r[i + 3]; y++) acc32.fill(0, y * W + r[i], y * W + r[i + 2]);
    }
  }

  /** Premultiplied → straight alpha for pixels [p0, p1) (indices in pixels). */
  private convert(p0: number, p1: number) {
    const acc = this.acc, acc32 = this.acc32, out32 = this.out32, out = this.image!.data;
    for (let p = p0; p < p1; p++) {
      const v = acc32[p];
      if (v === 0 || v >>> 24 === 255) { out32[p] = v; continue; } // empty or opaque: as is
      const q = p * 4;
      const r = acc[q], g = acc[q + 1], b = acc[q + 2];
      const a = Math.max(acc[q + 3], r, g, b);
      if (a === 255) { out32[p] = (v | 0xff000000) >>> 0; continue; } // opaque: colour as is
      const k = 255 / a;
      out[q] = r * k; out[q + 1] = g * k; out[q + 2] = b * k; out[q + 3] = a;
    }
  }

  /** Converts what changed since last frame, then one putImageData. */
  private present() {
    const W = this.W;
    for (let y = 0; y < this.H; y++) {
      const lo = Math.min(this.prevLo[y], this.rowLo[y]), hi = Math.max(this.prevHi[y], this.rowHi[y]);
      if (hi > lo) this.convert(y * W + lo, y * W + hi);
    }
    for (const r of [this.prevDirty, this.dirty]) {
      for (let i = 0; i < r.length; i += 4) {
        for (let y = r[i + 1]; y < r[i + 3]; y++) this.convert(y * W + r[i], y * W + r[i + 2]);
      }
    }
    this.ctx.putImageData(this.image!, 0, 0);
  }

  /**
   * What a built-in / tone-mapped material writes for a linear colour: <tonemapping_fragment>
   * (ACES Filmic, which R3F sets) then <colorspace_fragment> (sRGB OETF).
   */
  private outputColor(r: number, g: number, b: number): [number, number, number] {
    const t = [r, g, b];
    if (this.toneMapping === ACESFilmicToneMapping) acesFilmic(r, g, b, this.toneMappingExposure, t);
    if (this.outputColorSpace === SRGBColorSpace) return [clamp01(srgbOETF(t[0])), clamp01(srgbOETF(t[1])), clamp01(srgbOETF(t[2]))];
    return [clamp01(t[0]), clamp01(t[1]), clamp01(t[2])];
  }

  private warnOnce(o: Object3D) {
    const k = `${o.type}:${(o as Mesh).geometry?.type}:${((o as Mesh).material as { type?: string })?.type}`;
    if (this.warned.has(k)) return;
    this.warned.add(k);
    console.warn(`[SoftwareRenderer] ${k} is not supported and was skipped.`);
  }
}
