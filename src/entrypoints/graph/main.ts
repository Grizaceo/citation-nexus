// Citation Nexus — study graph viewer (3D)
//
// Reads the IndexedDB study log (same origin as the popup, so the
// database is shared), builds the term/page/paper graph, and lays
// it out with a 3D force simulation rendered through raw WebGL2:
//
//   - nodes  → gl.POINTS with a soft-disc fragment shader
//              (analytic impostor, no textures)
//   - edges  → gl.LINES, alpha scaled by weight
//   - labels → a 2D canvas overlay, projected each frame
//
// No libraries, no network, no extra permissions — the whole
// renderer is ~300 lines of shader + matrix code, which keeps the
// extension bundle flat. Interaction: drag empty space to orbit,
// wheel to zoom, drag a node to move it, click for details.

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

const COLORS: Record<GraphNode["type"], [number, number, number]> = {
  paper: [0.48, 0.64, 1.0], // #7aa2ff
  term: [0.94, 0.72, 0.4], // #f0b866
  note: [0.55, 0.88, 0.6], // #8be09a
  page: [0.78, 0.57, 0.94], // #c792ea
};
const EDGE_COLOR: [number, number, number] = [0.55, 0.55, 0.72];

const glCtx = canvas.getContext("webgl2", { antialias: true, alpha: false });
if (!glCtx) {
  emptyEl.hidden = false;
  emptyEl.querySelector("p")!.textContent =
    "WebGL2 is not available in this browser — the 3D graph needs it.";
  throw new Error("no webgl2");
}
const gl: WebGL2RenderingContext = glCtx;

// ── Shaders ───────────────────────────────────────────────────
const POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aSize;
layout(location=2) in vec3 aColor;
layout(location=3) in float aAlpha;
uniform mat4 uMVP;
uniform float uScale;   // pixels per world unit at depth 1
out vec3 vColor;
out float vAlpha;
void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  gl_Position = clip;
  float dist = max(0.1, -clip.w);
  // Clamp: nodes near the camera plane would otherwise explode into
  // screen-covering sprites (gl_PointSize has an impl-dependent max).
  gl_PointSize = clamp(aSize * uScale / dist, 2.0, 180.0);
  vColor = aColor;
  vAlpha = aAlpha;
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
out vec4 frag;
void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d) * 2.0;
  if (r > 1.0) discard;
  // Soft edge + slight inner glow: cheap analytic impostor.
  float a = smoothstep(1.0, 0.55, r) * vAlpha;
  frag = vec4(vColor, a);
}`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aAlpha;
uniform mat4 uMVP;
out float vAlpha;
void main() {
  gl_Position = uMVP * vec4(aPos, 1.0);
  vAlpha = aAlpha;
}`;

const LINE_FS = `#version 300 es
precision highp float;
in float vAlpha;
uniform vec3 uColor;
out vec4 frag;
void main() {
  frag = vec4(uColor, vAlpha);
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

const pointLoc = {
  mvp: gl.getUniformLocation(pointProg, "uMVP"),
  scale: gl.getUniformLocation(pointProg, "uScale"),
  aPos: gl.getAttribLocation(pointProg, "aPos"),
  aSize: gl.getAttribLocation(pointProg, "aSize"),
  aColor: gl.getAttribLocation(pointProg, "aColor"),
  aAlpha: gl.getAttribLocation(pointProg, "aAlpha"),
};
const lineLoc = {
  mvp: gl.getUniformLocation(lineProg, "uMVP"),
  color: gl.getUniformLocation(lineProg, "uColor"),
  aPos: gl.getAttribLocation(lineProg, "aPos"),
  aAlpha: gl.getAttribLocation(lineProg, "aAlpha"),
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

function m4Mul3(a: Mat4, b: Mat4, c: Mat4): Mat4 {
  return m4Mul(m4Mul(a, b), c);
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
}

let nodes: SimNode[] = [];
let edges: GraphEdge[] = [];
let nodeById = new Map<string, SimNode>();
let selected: SimNode | null = null;
let hover: SimNode | null = null;
let dragging: SimNode | null = null;
let panning = false;
let dragMoved = false;
let alpha = 1;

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
}
window.addEventListener("resize", resize);
resize();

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
  });
  alpha = 1;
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
let pointVbo: WebGLBuffer | null = null;
let lineVbo: WebGLBuffer | null = null;
let pointCount = 0;
let edgeVertCount = 0;

function upload(): void {
  // Interleaved: pos3, size1, color3, alpha1 → 8 floats per node.
  const pdata = new Float32Array(nodes.length * 8);
  nodes.forEach((n, i) => {
    const o = i * 8;
    pdata[o] = n.x; pdata[o + 1] = n.y; pdata[o + 2] = n.z;
    pdata[o + 3] = n.r * 2.4; // world size → point px via uScale
    const c = COLORS[n.type];
    pdata[o + 4] = c[0]; pdata[o + 5] = c[1]; pdata[o + 6] = c[2];
    pdata[o + 7] = n.type === "page" ? 0.75 : 0.95;
  });
  if (!pointVbo) pointVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, pointVbo);
  gl.bufferData(gl.ARRAY_BUFFER, pdata, gl.DYNAMIC_DRAW);
  pointCount = nodes.length;

  const ldata = new Float32Array(edges.length * 2 * 4);
  let w = 0;
  for (const e of edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b) continue;
    const alpha = Math.min(0.6, 0.1 + e.weight * 0.09);
    ldata[w++] = a.x; ldata[w++] = a.y; ldata[w++] = a.z; ldata[w++] = alpha;
    ldata[w++] = b.x; ldata[w++] = b.y; ldata[w++] = b.z; ldata[w++] = alpha;
  }
  edgeVertCount = w / 4;
  if (!lineVbo) lineVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
  gl.bufferData(gl.ARRAY_BUFFER, ldata, gl.DYNAMIC_DRAW);
}

// ── Render ────────────────────────────────────────────────────
function mvp(): Mat4 {
  const proj = m4Perspective((55 * Math.PI) / 180, W / Math.max(1, H), 1, 4000);
  const view = m4Mul3(
    m4Trans(0, 0, -camDist),
    m4RotX(camPitch),
    m4RotY(camYaw)
  );
  return m4Mul(proj, view);
}

function draw(): void {
  gl.clearColor(0.05, 0.05, 0.08, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const m = mvp();

  // Edges first (they sit "behind" nodes visually via depth).
  gl.useProgram(lineProg);
  gl.uniformMatrix4fv(lineLoc.mvp, false, m);
  gl.uniform3f(lineLoc.color, EDGE_COLOR[0], EDGE_COLOR[1], EDGE_COLOR[2]);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
  const lf = 4; // pos3 + alpha1
  gl.enableVertexAttribArray(lineLoc.aPos);
  gl.vertexAttribPointer(lineLoc.aPos, 3, gl.FLOAT, false, lf * 4, 0);
  gl.enableVertexAttribArray(lineLoc.aAlpha);
  gl.vertexAttribPointer(lineLoc.aAlpha, 1, gl.FLOAT, false, lf * 4, 12);
  gl.drawArrays(gl.LINES, 0, edgeVertCount);

  // Nodes as point sprites.
  gl.useProgram(pointProg);
  gl.uniformMatrix4fv(pointLoc.mvp, false, m);
  // uScale: world→px factor. With perspective, point size ≈
  // worldSize * projScale / viewDepth; we fold projScale into u.
  // gl_PointSize is in device px, so scale by the drawing buffer height.
  const projScale = (gl.drawingBufferHeight / 2) / Math.tan((55 * Math.PI) / 360);
  gl.uniform1f(pointLoc.scale, projScale);
  gl.bindBuffer(gl.ARRAY_BUFFER, pointVbo);
  const nf = 8; // pos3,size1,color3,alpha1
  gl.enableVertexAttribArray(pointLoc.aPos);
  gl.vertexAttribPointer(pointLoc.aPos, 3, gl.FLOAT, false, nf * 4, 0);
  gl.enableVertexAttribArray(pointLoc.aSize);
  gl.vertexAttribPointer(pointLoc.aSize, 1, gl.FLOAT, false, nf * 4, 12);
  gl.enableVertexAttribArray(pointLoc.aColor);
  gl.vertexAttribPointer(pointLoc.aColor, 3, gl.FLOAT, false, nf * 4, 16);
  gl.enableVertexAttribArray(pointLoc.aAlpha);
  gl.vertexAttribPointer(pointLoc.aAlpha, 1, gl.FLOAT, false, nf * 4, 28);
  gl.drawArrays(gl.POINTS, 0, pointCount);

  drawLabels(m);
}

function labelText(n: SimNode): string {
  return n.label.length > 30 ? `${n.label.slice(0, 29)}…` : n.label;
}

function drawLabels(m: Mat4): void {
  lctx.clearRect(0, 0, W, H);
  lctx.textAlign = "center";
  for (const n of nodes) {
    const p = project(m, n.x, n.y, n.z);
    n.sx = p?.x ?? -999;
    n.sy = p?.y ?? -999;
    n.behind = !p;
    if (!p) continue;
    // Apparent radius shrinks with depth — scale label priority too.
    const depthFade = Math.min(1, 500 / Math.max(80, p.w * 60));
    const show =
      n === selected || n === hover || n.type === "paper" ||
      (n.weight >= 3 && depthFade > 0.45);
    if (!show) continue;
    const size = (n === selected || n === hover ? 12 : 10) * depthFade;
    if (size < 6) continue;
    lctx.font = `${n === selected || n === hover ? "600 " : ""}${size}px system-ui`;
    lctx.fillStyle =
      n === selected ? "#ffffff" : `rgba(214,214,235,${0.85 * depthFade})`;
    lctx.fillText(labelText(n), n.sx, n.sy - n.r * depthFade - 6);
  }
}

function frame(): void {
  // A few sim ticks per frame while hot — settles fast, stays cheap.
  for (let i = 0; i < 3; i++) tick();
  upload();
  draw();
  requestAnimationFrame(frame);
}

// ── Interaction ───────────────────────────────────────────────
function pick(mx: number, my: number): SimNode | null {
  let best: SimNode | null = null;
  let bestD = Infinity;
  for (const n of nodes) {
    if (n.behind) continue;
    const d = Math.hypot(n.sx - mx, n.sy - my);
    // Screen-space radius approximates the sprite size.
    const m = mvp();
    const p = project(m, n.x, n.y, n.z);
    if (!p) continue;
    const apparent = (n.r * 2.4 * (H / 2)) / Math.max(1, p.w) / Math.tan((55 * Math.PI) / 360) / 2;
    if (d <= Math.max(8, apparent) && d < bestD) {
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
    // Move the node on the camera-facing plane: right/up vectors
    // in world space, scaled by depth so drag speed feels constant.
    const m = mvp();
    const proj = project(m, dragging.x, dragging.y, dragging.z);
    if (proj) {
      const scale = proj.w / ((H / 2) / Math.tan((55 * Math.PI) / 360));
      // camera right = (cos yaw, 0, -sin yaw)… approximate via yaw only
      const cy = Math.cos(camYaw), sy = Math.sin(camYaw);
      const cp = Math.cos(camPitch), sp = Math.sin(camPitch);
      // right vector (world) and up vector (world) of the camera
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
  hover = pick(p.x, p.y);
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
  hover = null;
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    camDist = Math.max(CAM_MIN, Math.min(CAM_MAX, camDist * (1 + e.deltaY * 0.001)));
  },
  { passive: false }
);

function select(n: SimNode | null): void {
  selected = n;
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
  if (n.meta?.url) {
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
  detailEl.hidden = true;
});

// Debug/testing handle — read-only view of sim state.
(window as unknown as { __nxGraph?: unknown }).__nxGraph = {
  nodes: () => nodes.map((n) => ({ id: n.id, label: n.label, sx: n.sx, sy: n.sy, behind: n.behind, r: n.r })),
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
    sx: 0, sy: 0, behind: false,
  }));
  nodeById = new Map(nodes.map((n) => [n.id, n]));
  edges = graph.edges;
  seed();
  // Pre-run so the first paint is already settled.
  for (let i = 0; i < 260 && alpha > 0.02; i++) tick();
  upload();
  requestAnimationFrame(frame);
}

void main();
