import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The popup's HTML and its TypeScript modules are two halves of a
// contract: every `getElementById("nx-…")` in the popup code must
// find its element in popup/index.html. A typo in an id is
// silent at runtime (the lookup returns null, the feature just
// never renders) and expensive to notice — so this test reads both
// sides and checks they agree.

const POPUP_DIR = resolve(process.cwd(), "src/entrypoints/popup");

const html = readFileSync(resolve(POPUP_DIR, "index.html"), "utf8");

const POPUP_MODULES = [
  "main.ts",
  "render.ts",
  "ai.ts",
  "embeddings.ts",
  "keywords.ts",
  "dev-tools.ts",
];

function idsUsedInCode(): string[] {
  const ids = new Set<string>();
  for (const file of POPUP_MODULES) {
    const src = readFileSync(resolve(POPUP_DIR, file), "utf8");
    for (const m of src.matchAll(/getElementById\(\s*"([^"]+)"\s*\)/g)) {
      ids.add(m[1]!);
    }
  }
  return [...ids].sort();
}

describe("popup DOM contract", () => {
  it("finds the ids the popup code looks up", () => {
    const ids = idsUsedInCode();
    // Sanity: the scan must actually find something, otherwise this
    // test would pass vacuously.
    expect(ids.length).toBeGreaterThan(10);
  });

  it("every id used in code exists in popup/index.html", () => {
    const missing = idsUsedInCode().filter(
      (id) => !new RegExp(`id="${id}"`).test(html)
    );
    expect(missing).toEqual([]);
  });

  it("the AI section ships the controls the hybrid features need", () => {
    for (const id of [
      "nx-ai",
      "nx-ai-status",
      "nx-ai-offline",
      "nx-ai-prepare",
      "nx-ai-digest",
      "nx-ai-output",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });
});
