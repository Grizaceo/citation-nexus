import { describe, it, expect } from "vitest";
import { extractArxivId, lookupArxivPaper, type PaperIndexEntry } from "./index";

const PAPERS = new Map<string, PaperIndexEntry>([
  ["1706.03762", { t: "Attention Is All You Need", a: "Vaswani et al.", y: 2017, c: "cs.CL", s: "abstract…" }],
]);

describe("extractArxivId", () => {
  it("extracts the bare id from prefixed and suffixed forms", () => {
    expect(extractArxivId("arXiv:1706.03762")).toBe("1706.03762");
    expect(extractArxivId("1706.03762v2")).toBe("1706.03762");
    expect(extractArxivId("arxiv.org/abs/2401.01234")).toBe("2401.01234");
  });
  it("returns null for non-arXiv text", () => {
    expect(extractArxivId("10.1038/nature12373")).toBeNull();
    expect(extractArxivId("Transformer")).toBeNull();
  });
});

describe("lookupArxivPaper", () => {
  it("resolves a known id to readable metadata", async () => {
    const p = await lookupArxivPaper("1706.03762", { papers: PAPERS });
    expect(p?.title).toBe("Attention Is All You Need");
    expect(p?.arxivId).toBe("1706.03762");
  });
  it("returns null on miss", async () => {
    expect(await lookupArxivPaper("9999.99999", { papers: PAPERS })).toBeNull();
  });
});
