// Citation Nexus — study graph viewer
//
// Reads the IndexedDB study log (same origin as the popup, so the
// database is shared), builds the term/page/paper graph, and lays
// it out with a tiny force simulation on a full-window canvas.
// Everything is local: no network, no extra permissions.

import { buildStudyGraph, type GraphNode, type GraphEdge } from "@/lib/study-graph";
import { listStudyEntries } from "@/lib/study-log";

const canvas = document.getElementById("nx-graph") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const statsEl = document.getElementById("nx-graph-stats")!;
const emptyEl = document.getElementById("nx-graph-empty")!;
const detailEl = document.getElementById("nx-graph-detail")!;
const detailTitle = document.getElementById("nx-graph-detail-title")!;
const detailType = document.getElementById("nx-graph-detail-type")!;
const detailMeta = document.getElementById("nx-graph-detail-meta")!;
const detailLinks = document.getElementById("nx-graph-detail-links")!;

const COLORS: Record<GraphNode["type"], string> = {
  paper: "#7aa2ff",
  term: "#f0b866",
  note: "#8be09a",
  page: "#c792ea",
};

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
}

let nodes: SimNode[] = [];
let edges: GraphEdge[] = [];
let nodeById = new Map<string, SimNode>();
let selected: SimNode | null = null;
let hover: SimNode | null = null;
let dragging: SimNode | null = null;
let dragMoved = false;
let alpha = 1;
let raf = 0;
let W = 0;
let H = 0;

function resize(): void {
  const dpr = window.devicePixelRatio || 1;
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", resize);
resize();

function radius(n: SimNode): number {
  return 5 + Math.sqrt(Math.max(1, n.weight)) * 2.2;
}

function seed(): void {
  const cx = W / 2;
  const cy = H / 2;
  nodes.forEach((n, i) => {
    const ang = (i / Math.max(1, nodes.length)) * Math.PI * 2;
    const rad = 40 + (i % 7) * 26;
    n.x = cx + Math.cos(ang) * rad + (Math.random() - 0.5) * 60;
    n.y = cy + Math.sin(ang) * rad + (Math.random() - 0.5) * 60;
    n.vx = 0;
    n.vy = 0;
    n.r = radius(n);
  });
  alpha = 1;
}

// ── Force simulation ──────────────────────────────────────────
// Three forces, all O(n²) worst case but n stays small (the log
// is capped at 200 entries → a few hundred nodes max):
//   repulsion  — every pair pushes apart (stronger for big nodes)
//   springs    — edges pull toward a rest length (~110px)
//   gravity    — weak pull to center keeps the graph on screen
function tick(): void {
  if (alpha < 0.01 && !dragging) return;
  const repulse = 2400;
  const k = 0.012;
  const rest = 110;
  const gravity = 0.0006;

  for (const n of nodes) {
    n.vx += (W / 2 - n.x) * gravity * n.r;
    n.vy += (H / 2 - n.y) * gravity * n.r;
  }

  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      let d2 = dx * dx + dy * dy;
      const min = (a.r + b.r) * 1.6;
      if (d2 < min * min) d2 = min * min;
      const d = Math.sqrt(d2);
      const f = repulse / d2;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
  }

  for (const e of edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b) continue;
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    const d = Math.max(1, Math.hypot(dx, dy));
    const f = (d - rest * (1 - Math.min(0.4, e.weight * 0.05))) * k * e.weight;
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  const damp = 0.82;
  for (const n of nodes) {
    if (n === dragging) continue;
    n.vx = (n.vx + (Math.random() - 0.5) * alpha * 0.4) * damp;
    n.vy = (n.vy + (Math.random() - 0.5) * alpha * 0.4) * damp;
    const sp = Math.hypot(n.vx, n.vy);
    const max = 8;
    if (sp > max) {
      n.vx = (n.vx / sp) * max;
      n.vy = (n.vy / sp) * max;
    }
    n.x += n.vx;
    n.y += n.vy;
    n.x = Math.max(n.r + 4, Math.min(W - n.r - 4, n.x));
    n.y = Math.max(n.r + 4, Math.min(H - n.r - 4, n.y));
  }
  alpha *= 0.985;
}

// ── Rendering ─────────────────────────────────────────────────
function label(n: SimNode): string {
  const t = n.label.length > 30 ? `${n.label.slice(0, 29)}…` : n.label;
  return t;
}

function draw(): void {
  ctx.clearRect(0, 0, W, H);

  ctx.lineWidth = 1;
  for (const e of edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b) continue;
    const hot = a === selected || b === selected || a === hover || b === hover;
    ctx.strokeStyle = hot
      ? "rgba(200, 200, 235, 0.5)"
      : `rgba(140, 140, 180, ${Math.min(0.35, 0.08 + e.weight * 0.05)})`;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  for (const n of nodes) {
    const r = n.r;
    ctx.beginPath();
    ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fillStyle = COLORS[n.type];
    ctx.globalAlpha = n.type === "page" ? 0.85 : 0.95;
    ctx.fill();
    ctx.globalAlpha = 1;

    if (n.weight > 1) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, r + 2.5, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.25)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const showLabel =
      n === selected || n === hover || n.weight >= 2 || n.type === "paper";
    if (showLabel) {
      ctx.font = n === selected || n === hover ? "600 11px system-ui" : "10px system-ui";
      ctx.textAlign = "center";
      ctx.fillStyle = n === selected ? "#fff" : "rgba(214,214,235,0.8)";
      ctx.fillText(label(n), n.x, n.y - r - 5);
    }
  }
}

function frame(): void {
  tick();
  draw();
  raf = requestAnimationFrame(frame);
}

// ── Interaction ───────────────────────────────────────────────
function pick(mx: number, my: number): SimNode | null {
  let best: SimNode | null = null;
  let bestD = Infinity;
  for (const n of nodes) {
    const d = Math.hypot(n.x - mx, n.y - my);
    if (d <= n.r + 4 && d < bestD) {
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

canvas.addEventListener("mousedown", (e) => {
  const p = toLocal(e);
  const n = pick(p.x, p.y);
  if (n) {
    dragging = n;
    dragMoved = false;
    alpha = Math.max(alpha, 0.35);
    e.preventDefault();
  }
});

canvas.addEventListener("mousemove", (e) => {
  const p = toLocal(e);
  if (dragging) {
    dragging.x = p.x;
    dragging.y = p.y;
    dragging.vx = 0;
    dragging.vy = 0;
    dragMoved = true;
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
  const p = toLocal(e);
  select(pick(p.x, p.y));
});

canvas.addEventListener("mouseleave", () => {
  hover = null;
});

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

  nodes = graph.nodes.map((n) => ({ ...n, x: 0, y: 0, vx: 0, vy: 0, r: 0 }));
  nodeById = new Map(nodes.map((n) => [n.id, n]));
  edges = graph.edges;
  seed();
  // Pre-run the simulation so the first paint is already settled.
  for (let i = 0; i < 220 && alpha > 0.02; i++) tick();
  raf = requestAnimationFrame(frame);
}

void main();
