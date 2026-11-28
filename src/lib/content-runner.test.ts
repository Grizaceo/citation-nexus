import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  runScanCycle,
  buildPageExcerpt,
  truncateContextAround,
  AI_CONTEXT_MAX_CHARS,
  PAGE_EXCERPT_MAX_CHARS,
  type ScanMessage,
} from "@/lib/content-runner";
import { getDefaultRegistry } from "@/patterns/registry";

const registry = getDefaultRegistry();

function mount(text: string): HTMLElement {
  document.body.innerHTML = "";
  const p = document.createElement("p");
  const t = document.createTextNode(text);
  p.appendChild(t);
  document.body.appendChild(p);
  return p;
}

describe("runScanCycle", () => {
  it("renders highlights into the DOM and emits CITATIONS_UPDATE", () => {
    const p = mount("We trained a Transformer on MNIST.");
    const sent: ScanMessage[] = [];
    const n = runScanCycle(
      p,
      registry,
      { url: "https://example.com", title: "T" },
      (msg) => sent.push(msg),
      { showKeywords: true }
    );
    expect(n).toBeGreaterThan(0);
    expect(p.querySelectorAll("mark.nx-sentence").length).toBe(1);
    expect(p.querySelectorAll("span.nx-highlight").length).toBeGreaterThanOrEqual(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe("CITATIONS_UPDATE");
    expect(sent[0]!.payload.url).toBe("https://example.com");
    expect(sent[0]!.payload.title).toBe("T");
  });

  it("default behavior is sentence-only: no keyword highlights", () => {
    // Per the user vision: diagonal reading is the visual, citation
    // keywords should NOT be highlighted in the page by default.
    // The user can opt in via the popup's "Show citation keywords"
    // checkbox, which propagates through showKeywords: true.
    const p = mount("We trained a Transformer on MNIST.");
    const n = runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      () => {}
    );
    expect(n).toBeGreaterThan(0);
    // Sentence wrapper IS rendered (diagonal reading).
    expect(p.querySelectorAll("mark.nx-sentence").length).toBe(1);
    // Keyword highlight spans are NOT emitted (no distraction).
    expect(p.querySelectorAll("span.nx-highlight").length).toBe(0);
  });

  it("showKeywords: false explicitly also suppresses keyword highlights", () => {
    const p = mount("Reference: arXiv:2401.01234.");
    const n = runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      () => {},
      { showKeywords: false }
    );
    expect(n).toBeGreaterThan(0);
    expect(p.querySelectorAll("mark.nx-sentence").length).toBe(1);
    expect(p.querySelectorAll("span.nx-highlight").length).toBe(0);
  });

  it("showKeywords: true renders keyword highlights AND sentence wrapper", () => {
    const p = mount("Reference: arXiv:2401.01234.");
    runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      () => {},
      { showKeywords: true }
    );
    expect(p.querySelectorAll("mark.nx-sentence").length).toBe(1);
    expect(p.querySelectorAll("span.nx-highlight").length).toBeGreaterThan(0);
  });

  it("returns 0 and emits no findings on plain prose", () => {
    const p = mount("Just plain prose without any matches.");
    const sent: ScanMessage[] = [];
    const n = runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      (msg) => sent.push(msg)
    );
    expect(n).toBe(0);
    expect(p.querySelectorAll("mark.nx-sentence, span.nx-highlight").length).toBe(0);
    // Even with no findings, the message is still sent (so the popup
    // can show a 0 count rather than stale data from a previous tab).
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.findings).toHaveLength(0);
  });

  it("captures the live URL and title from the page object", () => {
    const p = mount("Plain text.");
    const sent: ScanMessage[] = [];
    runScanCycle(
      p,
      registry,
      { url: "https://arxiv.org/abs/2401.01234", title: "Paper" },
      (msg) => sent.push(msg)
    );
    expect(sent[0]!.payload.url).toBe("https://arxiv.org/abs/2401.01234");
  });

  it("finding entries carry the fields the popup needs", () => {
    const p = mount("Llama-3 outperforms GPT-4o on MNIST.");
    const sent: ScanMessage[] = [];
    runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      (msg) => sent.push(msg)
    );
    const f = sent[0]!.payload.findings;
    for (const finding of f) {
      expect(finding).toHaveProperty("patternId");
      expect(finding).toHaveProperty("category");
      expect(finding).toHaveProperty("text");
      expect(finding).toHaveProperty("start");
      expect(finding).toHaveProperty("end");
    }
  });

  it("captures the sentence each finding was found in", () => {
    // The AI feature explains a citation *in the context it was cited
    // in*, so the scanner ships the sentence along with the match.
    const p = mount("We build on arXiv:2401.01234 for the tokenizer.");
    const sent: ScanMessage[] = [];
    runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      (msg) => sent.push(msg)
    );
    const finding = sent[0]!.payload.findings.find((f) =>
      f.text.includes("2401.01234")
    );
    expect(finding).toBeDefined();
    expect(finding!.context).toBe(
      "We build on arXiv:2401.01234 for the tokenizer."
    );
  });

  it("ships a collapsed page excerpt for the cloud-side digest", () => {
    const p = mount("Line one.\n\n   Line two.");
    const sent: ScanMessage[] = [];
    runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      (msg) => sent.push(msg)
    );
    expect(sent[0]!.payload.pageExcerpt).toBe("Line one. Line two.");
  });
});

describe("buildPageExcerpt", () => {
  it("excludes script and style bodies from the excerpt", () => {
    document.body.innerHTML = "";
    const div = document.createElement("div");
    div.innerHTML =
      "<p>Readable prose.</p>" +
      "<script>var secret = 'tracker-token-123';</script>" +
      "<style>.x { color: red; }</style>";
    document.body.appendChild(div);

    const excerpt = buildPageExcerpt(div);
    expect(excerpt).toContain("Readable prose.");
    expect(excerpt).not.toContain("tracker-token-123");
    expect(excerpt).not.toContain("color: red");
  });

  it("excludes noscript and template markup", () => {
    document.body.innerHTML = "";
    const div = document.createElement("div");
    div.innerHTML =
      "<p>Visible.</p>" +
      "<noscript>Enable JavaScript to see this.</noscript>" +
      "<template><p>Never rendered.</p></template>";
    document.body.appendChild(div);

    const excerpt = buildPageExcerpt(div);
    expect(excerpt).toContain("Visible.");
    expect(excerpt).not.toContain("Enable JavaScript");
    expect(excerpt).not.toContain("Never rendered");
  });

  it("still keeps the text of ordinary elements", () => {
    document.body.innerHTML = "";
    const div = document.createElement("div");
    div.innerHTML = "<p>First.</p><p>Second.</p><span>Third.</span>";
    document.body.appendChild(div);

    expect(buildPageExcerpt(div)).toBe("First. Second. Third.");
  });

  it("caps the excerpt at the documented limit", () => {
    document.body.innerHTML = "";
    const div = document.createElement("div");
    div.textContent = "x".repeat(PAGE_EXCERPT_MAX_CHARS + 500);
    document.body.appendChild(div);

    expect(buildPageExcerpt(div).length).toBe(PAGE_EXCERPT_MAX_CHARS);
  });
});

describe("truncateContextAround", () => {
  it("leaves a short sentence untouched", () => {
    const s = "We build on arXiv:2401.01234 for the tokenizer.";
    expect(truncateContextAround(s, "arXiv:2401.01234")).toBe(s);
  });

  it("keeps the match and bounds the length of a long sentence", () => {
    const padding = "filler ".repeat(200); // 1400 chars
    const sentence = `${padding}See arXiv:2401.01234 for details.${padding}`;
    const out = truncateContextAround(sentence, "arXiv:2401.01234");

    expect(out.length).toBeLessThanOrEqual(AI_CONTEXT_MAX_CHARS + 4);
    expect(out).toContain("arXiv:2401.01234");
    // The window is centred: the match is near the middle, not at
    // the very start of a blind prefix cut.
    expect(out.indexOf("arXiv:2401.01234")).toBeGreaterThan(0);
  });

  it("marks the trimmed ends with an ellipsis", () => {
    const sentence = `start ${"x ".repeat(400)} arXiv:2401.01234 ${"y ".repeat(400)} end`;
    const out = truncateContextAround(sentence, "arXiv:2401.01234");
    expect(out.startsWith("… ")).toBe(true);
    expect(out.endsWith(" …")).toBe(true);
  });

  it("falls back to the middle when the match is not in the sentence", () => {
    const sentence = "a".repeat(1000);
    const out = truncateContextAround(sentence, "not-present");
    expect(out.length).toBeLessThanOrEqual(AI_CONTEXT_MAX_CHARS + 4);
    expect(out).toContain("a");
  });

  it("respects word boundaries", () => {
    const sentence = `${"alpha ".repeat(150)}TARGET${" beta".repeat(150)}`;
    const out = truncateContextAround(sentence, "TARGET");
    expect(out).toContain("TARGET");
    // No half-words at the edges.
    expect(out.replace(/^… /, "").replace(/ …$/, "")).not.toMatch(
      /(^| )\S{1,3}$/
    );
  });
});

describe("runScanCycle context truncation", () => {
  it("truncates the shipped context to the AI context limit", () => {
    // A single "sentence" far longer than the limit: minified markup
    // dumped into a paragraph is the realistic version of this.
    const long = `${"prose ".repeat(300)}arXiv:2401.01234${" tail".repeat(300)}`;
    const p = mount(long);
    const sent: ScanMessage[] = [];
    runScanCycle(
      p,
      registry,
      { url: "u", title: "t" },
      (msg) => sent.push(msg)
    );

    const finding = sent[0]!.payload.findings.find((f) =>
      f.text.includes("2401.01234")
    );
    expect(finding).toBeDefined();
    expect(finding!.context.length).toBeLessThanOrEqual(
      AI_CONTEXT_MAX_CHARS + 4
    );
    expect(finding!.context).toContain("2401.01234");
  });
});
