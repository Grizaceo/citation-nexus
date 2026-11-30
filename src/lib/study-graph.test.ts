import { describe, it, expect } from "vitest";
import { buildStudyGraph } from "./study-graph";
import type { StudyEntry } from "./study-log";

function entry(partial: Partial<StudyEntry> & { ts: number }): StudyEntry {
  return {
    kind: "explain",
    subject: "arXiv:1706.03762",
    term: "arXiv:1706.03762",
    pageTitle: "Attention Is All You Need",
    pageUrl: "https://arxiv.org/abs/1706.03762",
    answer: "…",
    source: "on-device",
    ...partial,
  };
}

describe("buildStudyGraph", () => {
  it("returns empty graph for no entries", () => {
    const g = buildStudyGraph([]);
    expect(g.nodes).toHaveLength(0);
    expect(g.edges).toHaveLength(0);
    expect(g.entries).toBe(0);
  });

  it("creates term→page edge for an explain entry", () => {
    const g = buildStudyGraph([entry({ ts: 1 })]);
    expect(g.nodes.map((n) => n.type).sort()).toEqual(["page", "term"]);
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]!.source).toMatch(/^term:/);
    expect(g.edges[0]!.target).toMatch(/^page:/);
  });

  it("adds paper node and paper→term edge when resolved", () => {
    const g = buildStudyGraph([
      entry({ ts: 1, paperArxivId: "1706.03762", paperTitle: "Attention Is All You Need" }),
    ]);
    const paper = g.nodes.find((n) => n.type === "paper");
    expect(paper?.id).toBe("paper:1706.03762");
    expect(paper?.meta?.url).toBe("https://arxiv.org/abs/1706.03762");
    expect(g.edges.some((e) => e.source === "paper:1706.03762")).toBe(true);
  });

  it("merges repeated entries into weighted edges", () => {
    const g = buildStudyGraph([
      entry({ ts: 1 }),
      entry({ ts: 2, answer: "different" }),
      entry({ ts: 3 }),
    ]);
    expect(g.entries).toBe(3);
    expect(g.nodes.filter((n) => n.type === "term")).toHaveLength(1);
    expect(g.edges[0]!.weight).toBe(3);
  });

  it("selection entries add weight to the page without new nodes", () => {
    const g = buildStudyGraph([
      entry({ ts: 1, kind: "selection", subject: "some passage", term: undefined }),
    ]);
    expect(g.nodes.every((n) => n.type === "page")).toBe(true);
    expect(g.edges).toHaveLength(0);
    expect(g.nodes[0]!.weight).toBe(1);
  });

  it("groups terms case-insensitively", () => {
    const g = buildStudyGraph([
      entry({ ts: 1, term: "ArXiv:1706.03762" }),
      entry({ ts: 2, term: "arxiv:1706.03762" }),
    ]);
    expect(g.nodes.filter((n) => n.type === "term")).toHaveLength(1);
  });
});
