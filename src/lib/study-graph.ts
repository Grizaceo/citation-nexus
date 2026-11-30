// Citation Nexus — study graph
//
// Turns the flat study log (IndexedDB entries, see study-log.ts)
// into a small property graph for the in-extension viewer:
//
//   term ──explained on──▶ page
//   paper ──resolved from──▶ term
//   note (selection) ──explained on──▶ page
//
// Node types drive the color coding in graph.html:
//   paper    — a resolved arXiv paper (the richest node: it has
//              title/authors/year from the bundled index)
//   term     — a citation term the user asked to explain
//   note     — an arbitrary text selection the user explained
//   page     — the page the explanation happened on
//
// Everything is derived locally from the log; no network, no
// extra storage. Edge weights are mention counts so the layout
// can pull frequently co-occurring nodes together.

import type { StudyEntry } from "./study-log";

export type GraphNodeType = "paper" | "term" | "note" | "page";

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  label: string;
  /** Extra payload shown in the detail panel (arxiv id, url…). */
  meta?: Record<string, string>;
  /** Accumulated edge weight touching this node. */
  weight: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  /** How many log entries produced this edge. */
  weight: number;
}

export interface StudyGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Number of log entries consumed. */
  entries: number;
}

function normalizeTerm(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function shortLabel(text: string, max = 48): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Build the graph. Pure — safe to unit test with fabricated
 *  entries. Entries are processed oldest→newest so "first seen"
 *  ordering is stable for layout seeding. */
export function buildStudyGraph(entries: StudyEntry[]): StudyGraph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();

  const node = (
    id: string,
    type: GraphNodeType,
    label: string,
    meta?: Record<string, string>
  ): GraphNode => {
    let n = nodes.get(id);
    if (!n) {
      n = { id, type, label, meta, weight: 0 };
      nodes.set(id, n);
    }
    return n;
  };

  const edge = (source: string, target: string): void => {
    const key = `${source}→${target}`;
    const e = edges.get(key);
    if (e) e.weight += 1;
    else edges.set(key, { source, target, weight: 1 });
    const s = nodes.get(source);
    const t = nodes.get(target);
    if (s) s.weight += 1;
    if (t) t.weight += 1;
  };

  const sorted = [...entries].sort((a, b) => a.ts - b.ts);
  for (const e of sorted) {
    const pageId = `page:${e.pageUrl || e.pageTitle || "unknown"}`;
    node(pageId, "page", shortLabel(e.pageTitle || e.pageUrl || "unknown page", 60), {
      url: e.pageUrl,
    });

    if (e.kind === "explain") {
      const termText = e.term ?? e.subject;
      const termId = `term:${normalizeTerm(termText)}`;
      node(termId, "term", shortLabel(termText), { term: termText });
      edge(termId, pageId);

      if (e.paperArxivId) {
        const paperId = `paper:${e.paperArxivId}`;
        node(paperId, "paper", shortLabel(e.paperTitle ?? e.paperArxivId, 60), {
          arxivId: e.paperArxivId,
          url: `https://arxiv.org/abs/${e.paperArxivId}`,
        });
        edge(paperId, termId);
      }
    } else {
      // Selection explanations: the "subject" is a passage
      // preview. Keying by its normalized text would explode the
      // node count (every selection is unique), so selections
      // only add weight to their page node — no extra node.
      const p = nodes.get(pageId);
      if (p) p.weight += 1;
    }
  }

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    entries: sorted.length,
  };
}
