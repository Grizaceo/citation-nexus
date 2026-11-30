import { describe, expect, it } from "vitest";
import { sameDocumentUrl } from "./tab-url";

describe("sameDocumentUrl", () => {
  it("matches identical URLs", () => {
    expect(sameDocumentUrl("https://a.org/p?q=1", "https://a.org/p?q=1")).toBe(true);
  });

  it("ignores the fragment", () => {
    expect(sameDocumentUrl("https://a.org/p#intro", "https://a.org/p#refs")).toBe(true);
    expect(sameDocumentUrl("https://a.org/p", "https://a.org/p#refs")).toBe(true);
  });

  it("tells different documents apart", () => {
    expect(sameDocumentUrl("https://a.org/p", "https://a.org/q")).toBe(false);
    expect(sameDocumentUrl("https://a.org/p?q=1", "https://a.org/p?q=2")).toBe(false);
    expect(
      sameDocumentUrl("https://private.example/notes", "https://arxiv.org/pdf/1706.03762")
    ).toBe(false);
  });

  it("never matches when either side is missing or unparseable", () => {
    expect(sameDocumentUrl("", "")).toBe(false);
    expect(sameDocumentUrl(undefined, "https://a.org/")).toBe(false);
    expect(sameDocumentUrl("https://a.org/", null)).toBe(false);
    expect(sameDocumentUrl("not a url", "not a url")).toBe(false);
  });
});
