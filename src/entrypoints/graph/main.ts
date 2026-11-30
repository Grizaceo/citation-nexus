// Citation Nexus — study graph viewer (3D)
//
// Reads the IndexedDB study log (same origin as the popup, so the
// database is shared), builds the term/page/paper graph, and lays
// it out with a 3D force simulation rendered through raw WebGL2.
//
// The visual language follows Graphium's GPU renderer
// (src/gpu/GraphiumGpuRenderer.js) but dependency-free:
//
//   - nodes  → gl.POINTS with an analytic sphere-impostor shader:
//              wrapped diffuse lighting, star glint, rim band whose
//              color encodes state (hover/selected/neighbor/dimmed)
//   - hubs   → second "aura" pass: exponential halo + cross flare
//   - edges  → gl.LINES, per-edge color, depth-faded alpha
//   - stars  → a static starfield of ~600 breathing points
//   - labels → a 2D canvas overlay, projected each frame
//
// No libraries, no network, no extra permissions. Interaction:
// drag empty space to orbit, wheel to zoom, drag a node to move
// it, click for details; selecting a node dims the rest.

import { buildStudyGraph, type GraphNode, type GraphEdge } from "@/lib/study-graph";
import { listStudyEntries } from "@/lib/study-log";

const canvas = document.getElementById("nx-graph") as HTMLCanvasElement;
const labelCanvas = document.getElementById("nx-graph-labels") as HTMLCanvasElement;
const lctx = labelCanvas.getContext("2d")!;
const statsEl = document.getElementById("nx-graph-stats")!;
const emptyEl = document.getElementById("nx-graph-empty")!;
const detailEl = document.getElementById("nx-graph-detail")!;
const detailTitle = document.getElementById("nx-graph-detail-title")!;
const detailType = document.getElementById("nx-graph-detail-type")!;
const detailMeta = document.getElementById("nx-graph-detail-meta")!;
const detailLinks = document.getElementById("nx-graph-detail-links")!;

// Node tints — Graphium-ish hues per kind.
const COLORS: Record<GraphNode["type"], [number, number, number]> = {
  paper: [0.48, 0.64, 1.0], // #7aa2ff
  term: [0.94, 0.72, 0.4], // #f0b866
  note: [0.55, 0.88, 0.6], // #8be09a
  page: [0.78, 0.57, 0.94], // #c792ea
};
const EDGE_SLATE: [number, number, number] = [0.36, 0.43, 0.52];
const FOV = 52; // Graphium uses 52°

const glCtx = canvas.getContext("webgl2", { antialias: true, alpha: false });
if (!glCtx) {
  emptyEl.hidden = false;
  emptyEl.querySelector("p")!.textContent =
    "WebGL2 is not available in this browser — the 3D graph needs it.";
  throw new Error("no webgl2");
}
const gl: WebGL2RenderingContext = glCtx;

// ── Shaders ───────────────────────────────────────────────────
// Sphere impostor adapted from Graphium's NODE_VERT/NODE_FRAG:
// point sprites give us a round quad; gl_PointCoord is the uv.
// uPass 0 = sphere, uPass 1 = hub aura (halo + cross flare).
const POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aSize;   // sprite width in world units
layout(location=2) in vec3 aColor;
layout(location=3) in float aAlpha;
layout(location=4) in float aState;
layout(location=5) in float aHub;
uniform mat4 uMVP;
uniform float uScale;    // device px per world unit at depth 1
uniform float uDpr;      // device px per CSS px
uniform float uPass;
out vec4 vColor;
out float vAlpha;
out float vState;
out float vHub;
out float vDepth;
void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  gl_Position = clip;
  // With this projection (m[11] = -1), clip.w is the distance in
  // front of the camera: positive for visible points. (It was negated
  // here before, which pinned every sprite at the 40 px cap and
  // disabled the size-by-weight, depth fade and hub aura.)
  float dist = max(1.0, clip.w);
  vDepth = dist;
  // Aura pass draws a ~3.2x larger sprite so the halo can spill.
  float extent = (uPass > 0.5) ? 3.2 : 1.0;
  // Caps are in CSS px, so the look is the same on HiDPI screens.
  gl_PointSize = clamp(aSize * extent * uScale / dist, 3.0 * uDpr, 40.0 * extent * uDpr);
  vColor = vec4(aColor, aAlpha);
  vAlpha = aAlpha;
  vState = aState;
  vHub = aHub;
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec4 vColor;
in float vAlpha;
in float vState;
in float vHub;
in float vDepth;
uniform float uPass;
out vec4 frag;

// state: 0 normal · 1 neighbor · 2 selected · 3 dimmed · 4 hovered
vec3 rimFor(float s, vec3 col) {
  if (s > 3.5) return vec3(0.90, 0.75, 0.38);            // hover: amber
  if (s > 1.5) return vec3(0.37, 0.82, 0.64);            // selected: green
  if (s > 0.5) return mix(col * 1.25, vec3(0.82, 0.88, 0.95), 0.45);
  return col * 0.34;
}
float rimInner(float s) {
  return (s > 0.5 && s < 3.5) ? 0.66 : 0.76;
}

void main() {
  // gl_PointCoord only exists in the fragment stage.
  vec2 vUv = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(vUv, vUv);
  float r = sqrt(r2);
  float distFade = clamp(1.0 - vDepth / 3000.0, 0.45, 1.0);

  if (uPass > 0.5) {
    // Aura: exponential halo + cross flare, hubs only.
    if (r > 1.0 || vHub < 0.01) discard;
    float aura = exp(-max(r - 0.72, 0.0) * 3.8) * 0.16 * vHub;
    float crossX = exp(-abs(vUv.x) * 22.0) * exp(-abs(vUv.y) * 2.4);
    float crossY = exp(-abs(vUv.y) * 22.0) * exp(-abs(vUv.x) * 2.4);
    float cross = (crossX + crossY) * 0.18 * vHub;
    float a = clamp(aura + cross, 0.0, 0.24);
    if (a < 0.01) discard;
    frag = vec4(mix(vColor.rgb, vec3(0.92, 0.94, 0.98), 0.3), a);
    return;
  }

  if (r > 1.0) discard;

  // Dimmed nodes collapse to a faint ring (Graphium focus mode).
  if (vState > 2.5 && vState < 3.5) {
    float edgeSoft = 1.0 - smoothstep(0.82, 1.0, r);
    vec3 muted = mix(vec3(0.18, 0.22, 0.28), vColor.rgb, 0.35);
    frag = vec4(muted * 0.55, 0.30 * edgeSoft);
    return;
  }

  // Sphere: uv → sphere normal. Sphere edge sits at r≈0.90 of the
  // sprite so the quad has a little padding, like Graphium's 1.06.
  const float EDGE = 0.90;
  float sr = r / EDGE;
  if (sr > 1.0) discard;
  float z = sqrt(max(0.0, 1.0 - sr * sr));
  vec3 n = normalize(vec3(vUv / EDGE, z));
  float diff = max(dot(n, normalize(vec3(-0.35, 0.48, 0.80))), 0.0);
  float starGlint = exp(-sr * sr * 16.0) * 0.22;
  vec3 body = vColor.rgb * (0.64 + 0.38 * diff) + vec3(0.95, 0.96, 1.0) * starGlint;

  float rimBand = smoothstep(rimInner(vState), 0.96, sr);
  vec3 rimColor = rimFor(vState, vColor.rgb);
  vec3 finalRgb = mix(body, rimColor, rimBand * 0.85);

  float aa = 1.0 - smoothstep(0.92, 1.0, sr);
  frag = vec4(finalRgb, aa * distFade * vAlpha);
}`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aAlpha;
layout(location=2) in vec3 aColor;
uniform mat4 uMVP;
out vec3 vColor;
out float vAlpha;
out float vDepth;
void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  gl_Position = clip;
  vDepth = max(1.0, clip.w);
  vColor = aColor;
  vAlpha = aAlpha;
}`;

const LINE_FS = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
in float vDepth;
out vec4 frag;
void main() {
  float fade = clamp(1.0 - vDepth / 2500.0, 0.15, 1.0);
  frag = vec4(vColor, vAlpha * fade);
}`;

const STAR_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aMeta; // temp, alpha, phase, speed
uniform mat4 uMVP;
uniform float uTime;
out vec3 vCol;
out float vAlpha;
void main() {
  float breathe = 0.82 + 0.18 * sin(uTime * aMeta.w * 0.4 + aMeta.z * 6.2831);
  vAlpha = aMeta.y * 0.14 * breathe;
  vCol = mix(vec3(0.68, 0.76, 0.88), vec3(0.88, 0.82, 0.72), aMeta.x);
  gl_Position = uMVP * vec4(aPos, 1.0);
  // Constant px size — stars feel infinitely far.
  gl_PointSize = clamp(aMeta.y * 14.0, 1.0, 2.2);
}`;

const STAR_FS = `#version 300 es
precision highp float;
in vec3 vCol;
in float vAlpha;
out vec4 frag;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  frag = vec4(vCol, exp(-r2 * 3.5) * vAlpha);
}`;

function compile(type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) ?? "shader error");
  }
  return s;
}

function program(vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(p) ?? "link error");
  }
  return p;
}

const pointProg = program(POINT_VS, POINT_FS);
const lineProg = program(LINE_VS, LINE_FS);
const starProg = program(STAR_VS, STAR_FS);

const pointLoc = {
  mvp: gl.getUniformLocation(pointProg, "uMVP"),
  scale: gl.getUniformLocation(pointProg, "uScale"),
  dpr: gl.getUniformLocation(pointProg, "uDpr"),
  pass: gl.getUniformLocation(pointProg, "uPass"),
  aPos: gl.getAttribLocation(pointProg, "aPos"),
  aSize: gl.getAttribLocation(pointProg, "aSize"),
  aColor: gl.getAttribLocation(pointProg, "aColor"),
  aAlpha: gl.getAttribLocation(pointProg, "aAlpha"),
  aState: gl.getAttribLocation(pointProg, "aState"),
  aHub: gl.getAttribLocation(pointProg, "aHub"),
};
const lineLoc = {
  mvp: gl.getUniformLocation(lineProg, "uMVP"),
  aPos: gl.getAttribLocation(lineProg, "aPos"),
  aAlpha: gl.getAttribLocation(lineProg, "aAlpha"),
  aColor: gl.getAttribLocation(lineProg, "aColor"),
};
const starLoc = {
  mvp: gl.getUniformLocation(starProg, "uMVP"),
  time: gl.getUniformLocation(starProg, "uTime"),
  aPos: gl.getAttribLocation(starProg, "aPos"),
  aMeta: gl.getAttribLocation(starProg, "aMeta"),
};

// ── Minimal mat4 (column-major, WebGL order) ──────────────────
type Mat4 = Float32Array;

function m4Perspective(fovY: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

function m4Mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
      o[c * 4 + r] = s;
    }
  }
  return o;
}

function m4RotX(a: number): Mat4 {
  const c = Math.cos(a), s = Math.sin(a);
  return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
}
function m4RotY(a: number): Mat4 {
  const c = Math.cos(a), s = Math.sin(a);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
}
function m4Trans(x: number, y: number, z: number): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = x; m[13] = y; m[14] = z;
  return m;
}

// Project a world point to CSS pixels. Returns null if behind camera.
function project(
  mvp: Mat4,
  x: number, y: number, z: number
): { x: number; y: number; w: number } | null {
  const cx = mvp[0]! * x + mvp[4]! * y + mvp[8]! * z + mvp[12]!;
  const cy = mvp[1]! * x + mvp[5]! * y + mvp[9]! * z + mvp[13]!;
  const cw = mvp[3]! * x + mvp[7]! * y + mvp[11]! * z + mvp[15]!;
  if (cw <= 0.01) return null;
  return {
    x: ((cx / cw) * 0.5 + 0.5) * W,
    y: (0.5 - (cy / cw) * 0.5) * H,
    w: cw,
  };
}

// ── Simulation state ──────────────────────────────────────────
interface SimNode extends GraphNode {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  r: number;
  sx: number; sy: number; // last projected screen pos (for labels/pick)
  behind: boolean;
  state: number; // 0 normal · 1 neighbor · 2 selected · 3 dim · 4 hover
}

let nodes: SimNode[] = [];
let edges: GraphEdge[] = [];
let adjacency = new Map<string, Set<string>>();
let nodeById = new Map<string, SimNode>();
let selected: SimNode | null = null;
let hover: SimNode | null = null;
let dragging: SimNode | null = null;
let panning = false;
let dragMoved = false;
let alpha = 1;
// Set when node data or visual state changed but positions did not —
// upload() is skipped while the sim is idle, so state changes must
// request a re-upload explicitly.
let needsUpload = true;
let starVbo: WebGLBuffer | null = null;
let starCount = 0;
let frameTime = 0;
/** Set by camera-only changes (zoom) that need a redraw but no sim. */
let camMoved = false;

// Camera: orbit yaw/pitch + distance. Graphium-style turntable.
let camYaw = 0.6;
let camPitch = 0.35;
let camDist = 420;
const CAM_MIN = 120;
const CAM_MAX = 1400;

let W = 0, H = 0, dpr = 1;

function resize(): void {
  dpr = window.devicePixelRatio || 1;
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = `${W}px`;
  canvas.style.height = `${H}px`;
  labelCanvas.width = Math.round(W * dpr);
  labelCanvas.height = Math.round(H * dpr);
  labelCanvas.style.width = `${W}px`;
  labelCanvas.style.height = `${H}px`;
  lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  gl.viewport(0, 0, canvas.width, canvas.height);
  needsUpload = true;
}
window.addEventListener("resize", resize);
resize();

// Context loss: the drawing buffer is gone until the browser restores
// it; on restore we reload so every GL object is recreated cleanly.
let contextLost = false;
canvas.addEventListener("webglcontextlost", (e) => {
  e.preventDefault();
  contextLost = true;
});
canvas.addEventListener("webglcontextrestored", () => {
  contextLost = false;
  location.reload();
});

function radius(n: SimNode): number {
  return 5 + Math.sqrt(Math.max(1, n.weight)) * 2.2;
}

function seed(): void {
  // Fibonacci sphere for initial positions — even spread in 3D.
  const n = nodes.length;
  const golden = Math.PI * (3 - Math.sqrt(5));
  nodes.forEach((node, i) => {
    const y = 1 - (i / Math.max(1, n - 1)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * i;
    const R = 130 + (i % 5) * 22;
    node.x = Math.cos(th) * rad * R;
    node.y = y * R;
    node.z = Math.sin(th) * rad * R;
    node.vx = node.vy = node.vz = 0;
    node.r = radius(node);
    node.state = 0;
  });
  alpha = 1;
}

function buildAdjacency(): void {
  adjacency = new Map();
  for (const e of edges) {
    if (!adjacency.has(e.source)) adjacency.set(e.source, new Set());
    if (!adjacency.has(e.target)) adjacency.set(e.target, new Set());
    adjacency.get(e.source)!.add(e.target);
    adjacency.get(e.target)!.add(e.source);
  }
}

function refreshStates(): void {
  const selId = selected?.id ?? null;
  const hovId = hover?.id ?? null;
  const neighbors = selId ? adjacency.get(selId) : null;
  for (const n of nodes) {
    if (n.id === selId) n.state = 2;
    else if (n.id === hovId) n.state = 4;
    else if (selId) n.state = neighbors?.has(n.id) ? 1 : 3;
    else n.state = 0;
  }
}

// ── 3D force simulation ───────────────────────────────────────
function tick(): void {
  if (alpha < 0.01 && !dragging && !panning) return;
  const repulse = 26000;
  const k = 0.014;
  const rest = 130;
  const gravity = 0.0012;

  for (const n of nodes) {
    n.vx += -n.x * gravity * n.r;
    n.vy += -n.y * gravity * n.r;
    n.vz += -n.z * gravity * n.r;
  }

  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
      let d2 = dx * dx + dy * dy + dz * dz;
      const min = (a.r + b.r) * 2.4;
      if (d2 < min * min) d2 = min * min;
      const d = Math.sqrt(d2);
      const f = repulse / d2;
      const fx = (dx / d) * f, fy = (dy / d) * f, fz = (dz / d) * f;
      a.vx += fx; a.vy += fy; a.vz += fz;
      b.vx -= fx; b.vy -= fy; b.vz -= fz;
    }
  }

  for (const e of edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b) continue;
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const d = Math.max(1, Math.hypot(dx, dy, dz));
    const f = (d - rest * (1 - Math.min(0.4, e.weight * 0.05))) * k * e.weight;
    const fx = (dx / d) * f, fy = (dy / d) * f, fz = (dz / d) * f;
    a.vx += fx; a.vy += fy; a.vz += fz;
    b.vx -= fx; b.vy -= fy; b.vz -= fz;
  }

  const damp = 0.84;
  for (const n of nodes) {
    if (n === dragging) continue;
    n.vx = (n.vx + (Math.random() - 0.5) * alpha * 0.5) * damp;
    n.vy = (n.vy + (Math.random() - 0.5) * alpha * 0.5) * damp;
    n.vz = (n.vz + (Math.random() - 0.5) * alpha * 0.5) * damp;
    const sp = Math.hypot(n.vx, n.vy, n.vz);
    const max = 9;
    if (sp > max) {
      n.vx = (n.vx / sp) * max;
      n.vy = (n.vy / sp) * max;
      n.vz = (n.vz / sp) * max;
    }
    n.x += n.vx; n.y += n.vy; n.z += n.vz;
    const bound = 380;
    const m = Math.hypot(n.x, n.y, n.z);
    if (m > bound) {
      n.x *= bound / m; n.y *= bound / m; n.z *= bound / m;
    }
  }
  alpha *= 0.985;
}

// ── GPU buffers ───────────────────────────────────────────────
// Node vertex: pos3, size1, color3, alpha1, state1, hub1 = 10 floats.
// Sprite world size keeps Graphium-like proportions: typical nodes
// land around 5–14 px radius on screen after perspective.
// 0.32 puts a weight-1 node at ~5 px radius and a heavy hub at ~11 px
// at the default camera distance (420), as intended above.
const NODE_SIZE_SCALE = 0.32; // n.r * this * 2 ≈ sprite world width
let pointVbo: WebGLBuffer | null = null;
let lineVbo: WebGLBuffer | null = null;
let pointCount = 0;
let edgeVertCount = 0;

function nodeState(n: SimNode): number {
  return n.state;
}
function nodeHub(n: SimNode): number {
  // Aura only for heavier nodes — Graphium's hubFactor analogue.
  return Math.max(0, Math.min(1, (n.weight - 2) / 5));
}

function upload(): void {
  refreshStates();
  const pdata = new Float32Array(nodes.length * 10);
  nodes.forEach((n, i) => {
    const o = i * 10;
    pdata[o] = n.x; pdata[o + 1] = n.y; pdata[o + 2] = n.z;
    pdata[o + 3] = n.r * NODE_SIZE_SCALE * 2;
    const c = COLORS[n.type];
    pdata[o + 4] = c[0]; pdata[o + 5] = c[1]; pdata[o + 6] = c[2];
    pdata[o + 7] = n.type === "page" ? 0.75 : 0.95;
    pdata[o + 8] = nodeState(n);
    pdata[o + 9] = nodeHub(n);
  });
  if (!pointVbo) pointVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, pointVbo);
  gl.bufferData(gl.ARRAY_BUFFER, pdata, gl.DYNAMIC_DRAW);
  pointCount = nodes.length;

  // Edge vertex: pos3, alpha1, color3 = 7 floats. Color is the
  // Graphium mix: slate pulled 28% toward the endpoint hues.
  const ldata = new Float32Array(edges.length * 2 * 7);
  let w = 0;
  const mixc = (a: SimNode | undefined, b: SimNode | undefined): [number, number, number] => {
    const ca = a ? COLORS[a.type] : EDGE_SLATE;
    const cb = b ? COLORS[b.type] : EDGE_SLATE;
    const avg: [number, number, number] = [(ca[0] + cb[0]) / 2, (ca[1] + cb[1]) / 2, (ca[2] + cb[2]) / 2];
    return [
      EDGE_SLATE[0]! + (avg[0] - EDGE_SLATE[0]!) * 0.28,
      EDGE_SLATE[1]! + (avg[1] - EDGE_SLATE[1]!) * 0.28,
      EDGE_SLATE[2]! + (avg[2] - EDGE_SLATE[2]!) * 0.28,
    ];
  };
  for (const e of edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b) continue;
    const alpha = Math.min(0.5, 0.08 + e.weight * 0.07);
    const col = mixc(a, b);
    ldata[w++] = a.x; ldata[w++] = a.y; ldata[w++] = a.z; ldata[w++] = alpha;
    ldata[w++] = col[0]; ldata[w++] = col[1]; ldata[w++] = col[2];
    ldata[w++] = b.x; ldata[w++] = b.y; ldata[w++] = b.z; ldata[w++] = alpha;
    ldata[w++] = col[0]; ldata[w++] = col[1]; ldata[w++] = col[2];
  }
  edgeVertCount = w / 7;
  if (!lineVbo) lineVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
  gl.bufferData(gl.ARRAY_BUFFER, ldata, gl.DYNAMIC_DRAW);
}

function ensureStarfield(): void {
  if (starVbo) return;
  // ~600 stars on a far shell — Graphium's STARFIELD, static meta.
  const N = 600;
  const data = new Float32Array(N * 7); // pos3 + meta4
  let s = 12345;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < N; i++) {
    const o = i * 7;
    // Uniform-ish direction on sphere, radius 1400–2600.
    const u = rnd() * 2 - 1;
    const th = rnd() * Math.PI * 2;
    const rad = Math.sqrt(1 - u * u);
    const R = 1400 + rnd() * 1200;
    data[o] = Math.cos(th) * rad * R;
    data[o + 1] = u * R;
    data[o + 2] = Math.sin(th) * rad * R;
    data[o + 3] = rnd(); // temp → cool/warm mix
    data[o + 4] = 0.5 + rnd() * 0.9; // base alpha
    data[o + 5] = rnd(); // phase
    data[o + 6] = 0.5 + rnd() * 2.0; // breathe speed
  }
  starVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, starVbo);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  starCount = N;
}

// ── Render ────────────────────────────────────────────────────
let viewMat: Mat4 = new Float32Array(16);

function matrices(): Mat4 {
  const proj = m4Perspective((FOV * Math.PI) / 180, W / Math.max(1, H), 1, 5000);
  const view = m4Mul(m4Trans(0, 0, -camDist), m4Mul(m4RotX(camPitch), m4RotY(camYaw)));
  viewMat = view;
  return m4Mul(proj, view);
}

function bindPointAttribs(offsets: { pos: number; size: number; color: number; alpha: number; state: number; hub: number }): void {
  const set = (loc: number, size: number, offset: number) => {
    if (loc < 0) return;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 10 * 4, offset * 4);
  };
  set(pointLoc.aPos, 3, offsets.pos);
  set(pointLoc.aSize, 1, offsets.size);
  set(pointLoc.aColor, 3, offsets.color);
  set(pointLoc.aAlpha, 1, offsets.alpha);
  set(pointLoc.aState, 1, offsets.state);
  set(pointLoc.aHub, 1, offsets.hub);
}

function drawPoints(pass: number, m: Mat4): void {
  gl.useProgram(pointProg);
  gl.uniformMatrix4fv(pointLoc.mvp, false, m);
  gl.uniform1f(pointLoc.pass, pass);
  // gl_PointSize is device px: scale by drawing-buffer height.
  const projScale = (gl.drawingBufferHeight / 2) / Math.tan((FOV * Math.PI) / 360);
  gl.uniform1f(pointLoc.scale, projScale);
  gl.uniform1f(pointLoc.dpr, dpr);
  gl.bindBuffer(gl.ARRAY_BUFFER, pointVbo);
  bindPointAttribs({ pos: 0, size: 3, color: 4, alpha: 7, state: 8, hub: 9 });
  gl.drawArrays(gl.POINTS, 0, pointCount);
}

function draw(): void {
  // Graphium clear color: deep blue-black.
  gl.clearColor(7 / 255, 11 / 255, 18 / 255, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const m = matrices();

  // Starfield first — background layer, no depth writes.
  ensureStarfield();
  gl.useProgram(starProg);
  gl.uniformMatrix4fv(starLoc.mvp, false, m);
  gl.uniform1f(starLoc.time, frameTime);
  gl.bindBuffer(gl.ARRAY_BUFFER, starVbo);
  gl.enableVertexAttribArray(starLoc.aPos);
  gl.vertexAttribPointer(starLoc.aPos, 3, gl.FLOAT, false, 28, 0);
  gl.enableVertexAttribArray(starLoc.aMeta);
  gl.vertexAttribPointer(starLoc.aMeta, 4, gl.FLOAT, false, 28, 12);
  gl.depthMask(false);
  gl.drawArrays(gl.POINTS, 0, starCount);
  gl.depthMask(true);

  // Edges.
  gl.useProgram(lineProg);
  gl.uniformMatrix4fv(lineLoc.mvp, false, m);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
  const lf = 7; // pos3 + alpha1 + color3
  gl.enableVertexAttribArray(lineLoc.aPos);
  gl.vertexAttribPointer(lineLoc.aPos, 3, gl.FLOAT, false, lf * 4, 0);
  gl.enableVertexAttribArray(lineLoc.aAlpha);
  gl.vertexAttribPointer(lineLoc.aAlpha, 1, gl.FLOAT, false, lf * 4, 12);
  gl.enableVertexAttribArray(lineLoc.aColor);
  gl.vertexAttribPointer(lineLoc.aColor, 3, gl.FLOAT, false, lf * 4, 16);
  gl.drawArrays(gl.LINES, 0, edgeVertCount);

  // Hub aura pass (additive-ish glow, no depth write).
  gl.depthMask(false);
  drawPoints(1, m);
  gl.depthMask(true);

  // Sphere pass.
  drawPoints(0, m);

  drawLabels(m);
}

function labelText(n: SimNode): string {
  // Array.from iterates code points so surrogate pairs are never split.
  const chars = Array.from(n.label);
  return chars.length > 30 ? `${chars.slice(0, 29).join("")}…` : n.label;
}

function drawLabels(m: Mat4): void {
  lctx.clearRect(0, 0, W, H);
  lctx.textAlign = "center";
  for (const n of nodes) {
    const p = project(m, n.x, n.y, n.z);
    n.sx = p?.x ?? -999;
    n.sy = p?.y ?? -999;
    n.behind = !p;
    if (!p || n.state === 3) continue; // dimmed nodes lose their label
    // Apparent radius shrinks with depth — scale label priority too.
    const depthFade = Math.min(1, 500 / Math.max(80, p.w * 60));
    const show =
      n === selected || n === hover || n.state === 1 || n.type === "paper" ||
      (n.weight >= 3 && depthFade > 0.45);
    if (!show) continue;
    const size = (n === selected || n === hover ? 12 : 10) * depthFade;
    if (size < 6) continue;
    lctx.font = `${n === selected || n === hover ? "600 " : ""}${size}px system-ui`;
    lctx.fillStyle =
      n === selected ? "#ffffff" : `rgba(214,214,235,${0.85 * depthFade})`;
    lctx.fillText(labelText(n), n.sx, n.sy - n.r * 0.16 * 2 * depthFade - 6);
  }
}

/** While nothing moves, only the starfield's slow "breathing"
 *  changes between frames, so the idle graph redraws at ~15 fps
 *  instead of the display rate. Any interaction or a running
 *  simulation goes back to full rate immediately. */
const IDLE_FRAME_INTERVAL_S = 1 / 15;
let lastDrawAt = 0;

function frame(): void {
  if (contextLost) return; // restored handler reloads the page
  const now = performance.now() / 1000;
  const active = alpha >= 0.01 || dragging !== null || panning || needsUpload || camMoved;
  if (!active && now - lastDrawAt < IDLE_FRAME_INTERVAL_S) {
    requestAnimationFrame(frame);
    return;
  }
  frameTime = now;
  lastDrawAt = now;
  camMoved = false;
  // A few sim ticks per frame while hot — settles fast, stays cheap.
  for (let i = 0; i < 3; i++) tick();
  // Skip the GPU re-upload while the sim is idle and nothing changed.
  if (alpha >= 0.01 || dragging || panning || needsUpload) {
    upload();
    needsUpload = false;
  }
  draw();
  requestAnimationFrame(frame);
}

// ── Interaction ───────────────────────────────────────────────
function pick(mx: number, my: number): SimNode | null {
  let best: SimNode | null = null;
  let bestD = Infinity;
  const m = matrices();
  const tanHalf = Math.tan((FOV * Math.PI) / 360);
  for (const n of nodes) {
    if (n.behind || n.state === 3) continue;
    const p = project(m, n.x, n.y, n.z);
    if (!p) continue;
    const d = Math.hypot(n.sx - mx, n.sy - my);
    // The sprite's drawn size, in CSS px, computed exactly as the
    // vertex shader does (same depth, same 3–40 px clamp), so a click
    // on the visible edge of a node selects it. 7 px minimum radius
    // keeps small, distant nodes clickable.
    const worldW = n.r * NODE_SIZE_SCALE * 2;
    const diameter = Math.min(
      40,
      Math.max(3, (worldW * (H / 2)) / (tanHalf * Math.max(1, p.w)))
    );
    const apparent = Math.max(7, diameter / 2);
    if (d <= apparent && d < bestD) {
      best = n;
      bestD = d;
    }
  }
  return best;
}

function toLocal(e: MouseEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

let lastMouse = { x: 0, y: 0 };

canvas.addEventListener("mousedown", (e) => {
  const p = toLocal(e);
  lastMouse = p;
  const n = pick(p.x, p.y);
  if (n) {
    dragging = n;
    dragMoved = false;
    alpha = Math.max(alpha, 0.35);
  } else {
    panning = true;
  }
  e.preventDefault();
});

canvas.addEventListener("mousemove", (e) => {
  const p = toLocal(e);
  const dx = p.x - lastMouse.x;
  const dy = p.y - lastMouse.y;
  lastMouse = p;
  if (dragging) {
    // Move the node on the camera-facing plane.
    const m = matrices();
    const proj = project(m, dragging.x, dragging.y, dragging.z);
    if (proj) {
      const scale = proj.w / ((H / 2) / Math.tan((FOV * Math.PI) / 360));
      const cy = Math.cos(camYaw), sy = Math.sin(camYaw);
      const cp = Math.cos(camPitch), sp = Math.sin(camPitch);
      const rx = cy, rz = -sy;
      const ux = -sy * sp, uy = cp, uz = -cy * sp;
      dragging.x += (rx * dx + ux * dy) * scale * 2.2;
      dragging.y += (uy * dy) * scale * 2.2;
      dragging.z += (rz * dx + uz * dy) * scale * 2.2;
      dragging.vx = dragging.vy = dragging.vz = 0;
    }
    dragMoved = true;
    return;
  }
  if (panning) {
    camYaw += dx * 0.005;
    camPitch = Math.max(-1.2, Math.min(1.2, camPitch + dy * 0.005));
    alpha = Math.max(alpha, 0.15);
    return;
  }
  const prev = hover;
  hover = pick(p.x, p.y);
  if (hover !== prev) {
    refreshStates();
    needsUpload = true;
  }
  canvas.style.cursor = hover ? "pointer" : "grab";
});

canvas.addEventListener("mouseup", (e) => {
  if (dragging) {
    if (!dragMoved) select(dragging);
    dragging = null;
    return;
  }
  if (panning) {
    panning = false;
    return;
  }
  const p = toLocal(e);
  select(pick(p.x, p.y));
});

canvas.addEventListener("mouseleave", () => {
  if (!hover) return;
  hover = null;
  // Repaint without the hover highlight; otherwise it stays stuck on
  // the node until the next unrelated upload.
  refreshStates();
  needsUpload = true;
  canvas.style.cursor = "grab";
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    camDist = Math.max(CAM_MIN, Math.min(CAM_MAX, camDist * (1 + e.deltaY * 0.001)));
    camMoved = true;
  },
  { passive: false }
);

function select(n: SimNode | null): void {
  selected = n;
  refreshStates();
  needsUpload = true;
  if (!n) {
    detailEl.hidden = true;
    return;
  }
  detailEl.hidden = false;
  detailTitle.textContent = n.label;
  detailType.textContent = `${n.type} · weight ${n.weight}`;
  const meta = n.meta?.arxivId ?? n.meta?.term ?? n.meta?.url ?? "";
  detailMeta.textContent = meta;
  detailLinks.replaceChildren();
  // Only web links: the URL comes from the study log (ultimately from
  // a page), and a `javascript:` or `chrome-extension:` href would run
  // or open with this page's privileges when clicked.
  if (n.meta?.url && /^https?:\/\//i.test(n.meta.url)) {
    const a = document.createElement("a");
    a.href = n.meta.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = n.type === "paper" ? "Open on arXiv ↗" : "Open page ↗";
    detailLinks.append(a);
  }
}

document.getElementById("nx-graph-detail-close")!.addEventListener("click", () => {
  selected = null;
  refreshStates();
  needsUpload = true;
  detailEl.hidden = true;
});

// Debug/testing handle — read-only view of sim state.
(window as unknown as { __nxGraph?: unknown }).__nxGraph = {
  nodes: () => nodes.map((n) => ({ id: n.id, label: n.label, sx: n.sx, sy: n.sy, behind: n.behind, r: n.r, state: n.state })),
  pick,
};

// ── Boot ──────────────────────────────────────────────────────
async function main(): Promise<void> {
  const entries = await listStudyEntries();
  const graph = buildStudyGraph(entries);

  if (graph.nodes.length === 0) {
    emptyEl.hidden = false;
    statsEl.textContent = "";
    return;
  }
  emptyEl.hidden = true;

  const counts = { paper: 0, term: 0, page: 0, note: 0 };
  for (const n of graph.nodes) counts[n.type]++;
  statsEl.textContent = ` · ${graph.entries} answers · ${counts.paper} papers · ${counts.term} terms · ${counts.page} pages`;

  nodes = graph.nodes.map((n) => ({
    ...n, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, r: 0,
    sx: 0, sy: 0, behind: false, state: 0,
  }));
  nodeById = new Map(nodes.map((n) => [n.id, n]));
  edges = graph.edges;
  buildAdjacency();
  seed();
  // Pre-run so the first paint is already settled. Each tick is O(n²)
  // on node pairs, so scale the count down for large graphs to keep
  // the initial freeze bounded.
  const preRun = nodes.length < 300 ? 260 : nodes.length < 600 ? 140 : 60;
  for (let i = 0; i < preRun && alpha > 0.02; i++) tick();
  upload();
  requestAnimationFrame(frame);
}

void main();
